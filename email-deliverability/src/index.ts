// Email deliverability tool (`email-deliverability`, provides `mailbox.warmup@1`). Providers:
// `mailreach` (recommended) and `warmup-inbox`. The tool also watches each mailbox's trailing 7-day
// bounce and complaint rates (from core's delivery events, kept per day in tool_email_deliverability):
// over 5% bounce or 0.3% complaint it halves the mailbox's daily cap, once, by asking core through the
// `deliverability.cap_lower_requested` event (core lowers the cap, never raises it), and raises a
// Today card until the rates recover. The cap is never restored automatically.
import { z } from 'zod';
import { ZtrError, defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import { MAILREACH, WARMUP_INBOX, MAILREACH_ID, WARMUP_INBOX_ID, createProvider, type WarmupStatus } from './providers.js';
import { sqlRepo, type DeliverabilityRepo, type MailboxRow } from './repo.js';
import { assess, halve, windowStart, type Assessment, type Breach } from './rules.js';

export { createProvider, MAILREACH, WARMUP_INBOX, MAILREACH_ID, WARMUP_INBOX_ID } from './providers.js';
export { assess, halve, BOUNCE_LIMIT, COMPLAINT_LIMIT } from './rules.js';
export type { DeliverabilityRepo } from './repo.js';

export const TOOL_ID = 'email-deliverability';
export const PROVIDER_ID = MAILREACH_ID;
export const CAP_LOWER_EVENT = 'deliverability.cap_lower_requested';

const Reason = z.enum(['bounce', 'complaint', 'both']);
const pct = (r: number) => `${(Math.round(r * 1000) / 10).toString()}%`;

export const RefreshOutput = z.object({
  checked: z.number().int(),
  halved: z.array(z.object({ mailboxId: z.string(), address: z.string(), from: z.number().int(), to: z.number().int(), reason: Reason })),
  recovered: z.array(z.object({ mailboxId: z.string(), address: z.string() })),
});
export const StatusOutput = z.object({
  mailboxes: z.array(
    z.object({
      id: z.string(),
      address: z.string(),
      dns: z.string(),
      blocklists: z.string(),
      warmup: z.string(),
      sent7d: z.number().int(),
      bounceRate: z.string(),
      complaintRate: z.string(),
      dailyCap: z.number().int(),
      throttled: z.boolean(),
    }),
  ),
});
export const AlertsOutput = z.object({
  state: z.enum(['ok', 'warning']),
  message: z.string(),
  mailboxes: z.array(z.object({ id: z.string(), address: z.string(), reason: Reason, dailyCap: z.number().int(), originalCap: z.number().int() })),
});
export const WarmupInput = z.object({ mailboxId: z.uuid() });
export const WarmupOutput = z.object({ mailboxId: z.string(), address: z.string(), state: z.string() });

type Warmup = {
  start(ctx: never, i: { mailboxId: string }): Promise<void>;
  stop(ctx: never, i: { mailboxId: string }): Promise<void>;
  status(ctx: never, i: { mailboxId: string }): Promise<WarmupStatus>;
};

function dnsSummary(m: MailboxRow): string {
  const d = m.dns;
  if (!d) return 'not checked';
  const bad = [d.mx === false ? 'MX' : null, d.spf && d.spf !== 'pass' ? 'SPF' : null, d.dmarc && d.dmarc !== 'pass' ? 'DMARC' : null].filter(Boolean);
  return bad.length ? `problem: ${bad.join(', ')}` : 'ok';
}

export interface DeliverabilityOptions {
  repo?: DeliverabilityRepo;
}

export function createTool(o: DeliverabilityOptions = {}): ToolDef {
  const repo = o.repo ?? sqlRepo;
  const warmupOf = (ctx: ActionCtx) => ctx.capability('mailbox.warmup@1') as unknown as Promise<Warmup>;

  async function load(ctx: ActionCtx, mailboxId: string): Promise<MailboxRow> {
    const m = (await repo.mailboxes(ctx.tx)).find((x) => x.id === mailboxId);
    if (!m) throw new ZtrError('not_found', `mailbox "${mailboxId}" not found`);
    return m;
  }

  /** Recounts the trailing 7 days, then halves the cap of each mailbox over a limit (once) and closes recovered guards. */
  async function refreshNow(ctx: ActionCtx): Promise<z.infer<typeof RefreshOutput>> {
    const now = ctx.now();
    const since = windowStart(now);
    const inst = await repo.install(ctx.tx);
    const rows = await repo.aggregate(ctx.tx, since);
    await repo.upsertDays(ctx.tx, rows, now);
    const mailboxes = await repo.mailboxes(ctx.tx);
    const guards = new Map((await repo.openGuards(ctx.tx)).map((g) => [g.mailboxId, g]));
    const out: z.infer<typeof RefreshOutput> = { checked: mailboxes.length, halved: [], recovered: [] };
    for (const m of mailboxes) {
      const a = assess(rows.filter((r) => r.mailboxId === m.id), inst.minSends);
      const open = guards.get(m.id);
      if (a.breach && !open) {
        const to = halve(m.dailyCap);
        await repo.openGuard(
          ctx.tx,
          { mailboxId: m.id, reason: a.breach, originalCap: m.dailyCap, halvedCap: to, sends: a.sent, bounceRate: a.bounceRate, complaintRate: a.complaintRate },
          now,
        );
        await ctx.emit(CAP_LOWER_EVENT, { mailboxId: m.id, dailyCap: to, previousCap: m.dailyCap, reason: a.breach });
        await ctx.emit('deliverability.mailbox_flagged', { mailboxId: m.id, address: m.address, reason: a.breach, bounceRate: a.bounceRate, complaintRate: a.complaintRate });
        out.halved.push({ mailboxId: m.id, address: m.address, from: m.dailyCap, to, reason: a.breach });
      } else if (!a.breach && open && a.enoughData) {
        await repo.resolveGuard(ctx.tx, open.id, now);
        await ctx.emit('deliverability.mailbox_recovered', { mailboxId: m.id, address: m.address });
        out.recovered.push({ mailboxId: m.id, address: m.address });
      }
    }
    return out;
  }

  const refresh = defineAction({
    id: 'deliverability.refresh',
    version: 1,
    title: 'Check deliverability',
    description:
      "Recounts each mailbox's bounces and complaints over the last 7 days. A bounce rate over 5% or a complaint rate over 0.3% halves that mailbox's daily cap (once) and shows a card on the Dashboard.",
    input: z.object({}),
    output: RefreshOutput,
    effects: ['write'],
    permissions: ['policy:manage'],
    idempotent: true,
    handler: (ctx) => refreshNow(ctx),
  });

  const status = defineAction({
    id: 'deliverability.status',
    version: 1,
    title: 'Mailbox deliverability',
    description: 'Per mailbox: DNS, blocklists and warm-up state, and the bounce and complaint rate over the last 7 days.',
    input: z.object({}),
    output: StatusOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx) {
      const inst = await repo.install(ctx.tx);
      const days = await repo.days(ctx.tx, windowStart(ctx.now()));
      const mailboxes = await repo.mailboxes(ctx.tx);
      const guards = new Set((await repo.openGuards(ctx.tx)).map((g) => g.mailboxId));
      let w: Warmup | null = null;
      try {
        w = await warmupOf(ctx);
      } catch {
        w = null; // no active warm-up provider (needs a key): the other columns still show
      }
      const rows = [];
      for (const m of mailboxes) {
        const a: Assessment = assess(days.filter((d) => d.mailboxId === m.id), inst.minSends);
        let ws: WarmupStatus | null = null;
        if (w) ws = await w.status(undefined as never, { mailboxId: m.address }).catch(() => null);
        rows.push({
          id: m.id,
          address: m.address,
          dns: dnsSummary(m),
          blocklists: ws?.blocklists ?? 'unknown',
          warmup: ws ? ws.state : 'unknown',
          sent7d: a.sent,
          bounceRate: pct(a.bounceRate),
          complaintRate: pct(a.complaintRate),
          dailyCap: m.dailyCap,
          throttled: guards.has(m.id),
        });
      }
      return { mailboxes: rows };
    },
  });

  const alerts = defineAction({
    id: 'deliverability.alerts',
    version: 1,
    title: 'Deliverability alerts',
    description: 'Mailboxes whose daily cap was halved because of bounces or complaints and have not recovered.',
    input: z.object({}),
    output: AlertsOutput,
    effects: ['read'],
    permissions: ['messages:read'],
    idempotent: true,
    async handler(ctx) {
      const guards = await repo.openGuards(ctx.tx);
      const boxes = new Map((await repo.mailboxes(ctx.tx)).map((m) => [m.id, m]));
      const list = guards.map((g) => ({
        id: g.mailboxId,
        address: boxes.get(g.mailboxId)?.address ?? g.mailboxId,
        reason: g.reason,
        dailyCap: boxes.get(g.mailboxId)?.dailyCap ?? g.halvedCap,
        originalCap: g.originalCap,
      }));
      return list.length === 0
        ? { state: 'ok' as const, message: 'No mailbox is being held back for bounces or complaints.', mailboxes: [] }
        : {
            state: 'warning' as const,
            message: `${list.length} mailbox${list.length === 1 ? '' : 'es'} sending less because of bounces or complaints: ${list
              .map((l) => `${l.address} (cap ${l.originalCap} to ${l.dailyCap})`)
              .join(', ')}. Clean your list and check the mailbox before raising the cap again.`,
            mailboxes: list,
          };
    },
  });

  const start = defineAction({
    id: 'deliverability.warmup.start',
    version: 2,
    title: 'Start warm-up',
    description:
      'Starts the warm-up provider on a mailbox you already connected in its dashboard. The provider then sends and replies on its own network; this is outbound activity and needs approval.',
    input: WarmupInput,
    output: WarmupOutput,
    effects: ['write', 'outbound', 'spend'],
    permissions: ['policy:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const m = await load(ctx, input.mailboxId);
      const w = await warmupOf(ctx);
      await w.start(undefined as never, { mailboxId: m.address });
      const s = await w.status(undefined as never, { mailboxId: m.address });
      await ctx.emit('deliverability.warmup_started', { mailboxId: m.id, address: m.address });
      return { mailboxId: m.id, address: m.address, state: s.state };
    },
  });

  const stop = defineAction({
    id: 'deliverability.warmup.stop',
    version: 1,
    title: 'Stop warm-up',
    description: 'Stops the warm-up provider on a mailbox.',
    input: WarmupInput,
    output: WarmupOutput,
    effects: ['write'],
    permissions: ['policy:manage'],
    idempotent: true,
    async handler(ctx, input) {
      const m = await load(ctx, input.mailboxId);
      const w = await warmupOf(ctx);
      await w.stop(undefined as never, { mailboxId: m.address });
      const s = await w.status(undefined as never, { mailboxId: m.address });
      await ctx.emit('deliverability.warmup_stopped', { mailboxId: m.id, address: m.address });
      return { mailboxId: m.id, address: m.address, state: s.state };
    },
  });

  return defineTool({
    actions: [refresh, status, alerts, start, stop],
    providers: { [MAILREACH_ID]: createProvider(MAILREACH), [WARMUP_INBOX_ID]: createProvider(WARMUP_INBOX) },
    subscribers: {
      'message.bounced': async (ctx) => void (await refreshNow(ctx)),
      'message.complained': async (ctx) => void (await refreshNow(ctx)),
    },
  });
}

export type { Breach };
export default createTool();
