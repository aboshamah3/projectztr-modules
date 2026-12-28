// Inbound WhatsApp: core verifies the webhook (manifest `webhooks[]`, Meta's `x-hub-signature-256`
// with the app secret), stores the receipt once and emits `webhook.received`; this flow reads the
// raw body, stores each inbound message (threaded per contact), moves the contact's 24-hour window
// start, records template review results and the messages WhatsApp could not deliver. It never sends.
import type { ActionCtx } from '@ztr/sdk';
import { toE164 } from './common.js';
import type { TemplateStatus, WhatsAppRepo } from './repo.js';
import { META_CLOUD_ID } from './meta-cloud.js';
import { undeliveredReason } from './refusal.js';

/** Webhook slug → provider id. Only Meta signs its webhooks with a scheme core verifies. */
export const WEBHOOK_SLUGS = { 'whatsapp.meta-cloud': META_CLOUD_ID } as const;

/** Emitted once per new inbound message (ids only: no phone number, no message text). */
export const MESSAGE_RECEIVED = 'whatsapp.message.received';

/** Emitted once per accepted message that WhatsApp could not deliver (ids, Meta's code and the reason in plain words). */
export const MESSAGE_FAILED = 'whatsapp.message.failed';

export interface ParsedInbound {
  messages: { externalId: string; phone: string; body: string; at: Date }[];
  templates: { name: string; language: string | null; status: TemplateStatus; reason: string | null }[];
  /** Accepted messages that never arrived (`statuses[]`, status `failed`). */
  undelivered: { externalId: string; phone: string | null; code: number | null }[];
  businessNumber: string | null;
}

const TEMPLATE_EVENTS: Record<string, TemplateStatus> = {
  APPROVED: 'approved',
  REJECTED: 'rejected',
  PAUSED: 'paused',
  DISABLED: 'disabled',
  PENDING: 'pending',
  PENDING_DELETION: 'disabled',
  DELETED: 'disabled',
  ARCHIVED: 'disabled',
  UNARCHIVED: 'approved',
  REINSTATED: 'approved',
  IN_APPEAL: 'pending',
};

function textOf(m: Record<string, any>): string {
  if (m.type === 'text' && typeof m.text?.body === 'string') return m.text.body;
  if (m.type === 'button' && typeof m.button?.text === 'string') return m.button.text;
  if (m.type === 'interactive') {
    const r = m.interactive?.button_reply ?? m.interactive?.list_reply;
    if (typeof r?.title === 'string') return r.title;
  }
  return typeof m.type === 'string' ? `[${m.type}]` : '[message]';
}

/** Parses a Cloud API webhook body (Meta; 360dialog forwards the same shape). Null when it is not one. */
export function parseCloudWebhook(body: unknown): ParsedInbound | null {
  const b = body as { object?: unknown; entry?: unknown } | null;
  if (!b || b.object !== 'whatsapp_business_account' || !Array.isArray(b.entry)) return null;
  const out: ParsedInbound = { messages: [], templates: [], undelivered: [], businessNumber: null };
  for (const entry of b.entry as any[]) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = change?.value ?? {};
      if (change?.field === 'messages') {
        const display = toE164(v.metadata?.display_phone_number);
        if (display) out.businessNumber = display;
        for (const m of Array.isArray(v.messages) ? v.messages : []) {
          const phone = toE164(m?.from);
          const ts = Number(m?.timestamp);
          if (!phone || typeof m?.id !== 'string' || !Number.isFinite(ts) || ts <= 0) continue;
          out.messages.push({ externalId: m.id, phone, body: textOf(m), at: new Date(ts * 1000) });
        }
        for (const st of Array.isArray(v.statuses) ? v.statuses : []) {
          if (st?.status !== 'failed' || typeof st.id !== 'string' || st.id === '' || st.id.length > 300) continue;
          const code = Number(st.errors?.[0]?.code);
          out.undelivered.push({ externalId: st.id, phone: toE164(st.recipient_id), code: Number.isInteger(code) && code > 0 && code < 2 ** 31 ? code : null });
        }
      } else if (change?.field === 'message_template_status_update') {
        const status = TEMPLATE_EVENTS[String(v.event ?? '')];
        if (!status || typeof v.message_template_name !== 'string') continue;
        out.templates.push({
          name: v.message_template_name,
          language: typeof v.message_template_language === 'string' ? v.message_template_language : null,
          status,
          reason: typeof v.reason === 'string' && v.reason !== 'NONE' ? v.reason.slice(0, 300) : null,
        });
      }
    }
  }
  return out;
}

export interface WebhookOutcome {
  stored: number;
  duplicates: number;
  templatesUpdated: number;
  undelivered: number;
}

/** Applies a parsed webhook: inbound messages (window start), business number, undelivered messages, template statuses. */
export async function applyInbound(ctx: ActionCtx, repo: WhatsAppRepo, provider: string, p: ParsedInbound): Promise<WebhookOutcome> {
  const o: WebhookOutcome = { stored: 0, duplicates: 0, templatesUpdated: 0, undelivered: 0 };
  if (p.businessNumber) await repo.setBusinessNumber(ctx.tx, p.businessNumber);
  for (const m of p.messages) {
    const personId = await repo.personByPhone(ctx.tx, m.phone);
    const r = await repo.recordInbound(ctx.tx, { provider, externalId: m.externalId, phone: m.phone, personId, body: m.body, at: m.at });
    if (r.duplicate) {
      o.duplicates++;
      continue;
    }
    o.stored++;
    await ctx.emit(MESSAGE_RECEIVED, { contactId: r.contactId, personId, provider, at: m.at.toISOString() });
  }
  for (const u of p.undelivered) {
    // Our own message by the id Meta gave it; one sent from elsewhere belongs to whoever holds the number.
    const sent = await repo.sentMessage(ctx.tx, u.externalId);
    const personId = sent?.personId ?? (u.phone ? await repo.personByPhone(ctx.tx, u.phone) : null);
    const dispatchId = sent?.dispatchId ?? null;
    const reason = undeliveredReason(u.code);
    if (!(await repo.recordUndelivered(ctx.tx, { provider, externalId: u.externalId, personId, dispatchId, code: u.code, reason }))) continue;
    o.undelivered++;
    await ctx.emit(MESSAGE_FAILED, { personId, dispatchId, provider, code: u.code, reason });
  }
  for (const t of p.templates) o.templatesUpdated += await repo.setTemplateStatus(ctx.tx, t.name, t.language, t.status, t.reason);
  return o;
}

/** `webhook.received` subscriber: reads the stored receipt of one of this tool's endpoints. */
export async function onWebhook(ctx: ActionCtx, repo: WhatsAppRepo, payload: unknown): Promise<WebhookOutcome | null> {
  const p = payload as { receiptId?: unknown; slug?: unknown } | null;
  const slug = typeof p?.slug === 'string' ? p.slug : '';
  const provider = (WEBHOOK_SLUGS as Record<string, string>)[slug];
  if (!provider || typeof p?.receiptId !== 'string') return null;
  const raw = await repo.receiptBody(ctx.tx, p.receiptId);
  if (!raw) return null;
  let parsed: ParsedInbound | null;
  try {
    parsed = parseCloudWebhook(JSON.parse(Buffer.from(raw).toString('utf8')));
  } catch {
    return null;
  }
  if (!parsed) return null;
  return applyInbound(ctx, repo, provider, parsed);
}
