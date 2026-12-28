// Email tool (`email`): one-to-one email from the workspace's own mailboxes.
//
// Mailboxes are core records and the core sends (dispatch, after the policy gate); the tool is
// what makes those transports available to a workspace (see ./providers.ts) and shows the mailbox
// list and status on the tool's setup page. Every action here is also declared in tool.json
// (`actions[]`, same id and effects); the actions reach the core only through `ctx.run`.
import { z } from 'zod';
import { defineAction, defineTool, type ActionCtx, type ToolDef } from '@ztr/sdk';
import { PROVIDER_FOR_KIND, createProviders, type MailboxKind } from './providers.js';

export * from './providers.js';

export const TOOL_ID = 'email';

/** The part of the core `mailboxes.list` / `mailboxes.check` view this tool reads. */
const CoreMailbox = z.object({
  id: z.string(),
  kind: z.enum(['smtp_imap', 'gmail', 'microsoft']),
  address: z.string(),
  status: z.enum(['active', 'paused', 'disconnected', 'needs_reauth']),
  dailyCap: z.number(),
  health: z.unknown(),
});
type CoreMailbox = z.infer<typeof CoreMailbox>;

const PROVIDER_LABEL: Record<MailboxKind, string> = {
  smtp_imap: 'SMTP/IMAP',
  gmail: 'Gmail API',
  microsoft: 'Microsoft Graph',
};

export const MailboxRow = z.object({
  id: z.string(),
  address: z.string(),
  kind: z.enum(['smtp_imap', 'gmail', 'microsoft']),
  providerId: z.string(),
  provider: z.string(),
  status: z.enum(['active', 'paused', 'disconnected', 'needs_reauth']),
  dailyCap: z.number(),
  lastError: z.string().nullable(),
  checkedAt: z.string().nullable(),
});
export type MailboxRow = z.infer<typeof MailboxRow>;

function rowOf(m: CoreMailbox): MailboxRow {
  const h = (m.health && typeof m.health === 'object' ? m.health : {}) as { lastError?: unknown; checkedAt?: unknown };
  return {
    id: m.id,
    address: m.address,
    kind: m.kind,
    providerId: PROVIDER_FOR_KIND[m.kind],
    provider: PROVIDER_LABEL[m.kind],
    status: m.status,
    dailyCap: m.dailyCap,
    lastError: typeof h.lastError === 'string' && h.lastError ? h.lastError : null,
    checkedAt: typeof h.checkedAt === 'string' ? h.checkedAt : null,
  };
}

async function coreMailboxes(ctx: ActionCtx): Promise<MailboxRow[]> {
  const out = z.object({ mailboxes: z.array(CoreMailbox) }).parse(await ctx.run('mailboxes.list', {}));
  return out.mailboxes.map(rowOf);
}

export const MailboxListInput = z.object({}).strict();
export const MailboxListOutput = z.object({ rows: z.array(MailboxRow) });

export const listMailboxes = defineAction({
  id: 'email.mailboxes.list',
  version: 1,
  title: 'Mailboxes',
  description: 'Lists the connected mailboxes with how they are connected, their status, daily cap and last problem.',
  input: MailboxListInput,
  output: MailboxListOutput,
  effects: ['read'],
  permissions: ['messages:read'],
  idempotent: true,
  async handler(ctx) {
    return { rows: await coreMailboxes(ctx) };
  },
});

export const StatusInput = z.object({}).strict();
export const StatusOutput = z.object({
  state: z.enum(['no_mailbox', 'ok', 'attention']),
  message: z.string(),
  connected: z.number().int(),
  active: z.number().int(),
  needsAttention: z.number().int(),
});

export const status = defineAction({
  id: 'email.status',
  version: 1,
  title: 'Email status',
  description: 'Says whether mail can be sent: how many mailboxes are connected and how many need attention.',
  input: StatusInput,
  output: StatusOutput,
  effects: ['read'],
  permissions: ['messages:read'],
  idempotent: true,
  async handler(ctx) {
    const rows = await coreMailboxes(ctx);
    const active = rows.filter((r) => r.status === 'active').length;
    const attention = rows.filter((r) => r.status === 'disconnected' || r.status === 'needs_reauth').length;
    const base = { connected: rows.length, active, needsAttention: attention };
    if (rows.length === 0) {
      return { ...base, state: 'no_mailbox' as const, message: 'No mailbox is connected yet. Connect one under Mailboxes to send email.' };
    }
    if (attention > 0) {
      return {
        ...base,
        state: 'attention' as const,
        message: `${attention} of ${rows.length} mailbox(es) cannot send until they are reconnected.`,
      };
    }
    return { ...base, state: 'ok' as const, message: `${active} of ${rows.length} mailbox(es) can send.` };
  },
});

export const CheckInput = z.object({ id: z.string().min(1) }).strict();

export const checkMailbox = defineAction({
  id: 'email.mailboxes.check',
  version: 1,
  title: 'Check mailbox',
  description: 'Re-checks one mailbox (its logins or OAuth grant and its domain DNS) and stores the result as its health.',
  input: CheckInput,
  output: MailboxRow,
  effects: ['write'],
  permissions: ['messages:send'],
  idempotent: false,
  async handler(ctx, input) {
    return rowOf(CoreMailbox.parse(await ctx.run('mailboxes.check', { id: input.id })));
  },
});

export function createTool(): ToolDef {
  return defineTool({
    actions: [listMailboxes, status, checkMailbox],
    providers: createProviders(),
  });
}

export default createTool();
