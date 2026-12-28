// Shared by preview, launch, add_people and senders: calls to core's sequencing host
// actions, the launch approval ticket, sender readiness and the tool's own launch queries.
//
// Gate model (Decision 6): a person approves one launch auto-send limit (core `auto-send limit`, hash over the
// campaign's step templates, list, senders, daily cap and maximum people). Core's hand-off
// (`sequence.delegate`) re-checks that auto-send limit and runs the full policy gate per person, so
// nothing here re-implements the gate: preview and launch both use core's own screening.
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ZtrError, type ActionCtx, type ActionDef, type SequenceRun } from '@ztr/sdk';
import type { Tx } from '@ztr/db';

// ---- core host actions ----------------------------------------------------------------------

export interface DelegatePreview {
  total: number;
  eligible: number;
  excluded: { reason: string; count: number }[];
  samples: { personId: string; steps: { subject: string; text: string }[] }[];
  excludedIds: { personId: string; reason: string }[];
  maxPeople: number;
  campaignVersion: number;
  hash: string;
  steps: { index: number; waitDays: number; subjectField: string; bodyField: string }[];
  unsupported: { stepId: string; reason: string }[];
}

export interface DelegateResult {
  personId: string | null;
  enrolmentId: string | null;
  handedOff: boolean;
  reason?: string;
  already?: boolean;
}

export interface AutoSendLimitCheck {
  valid: boolean;
  reason?: string;
  hash: string | null;
}

export interface DomainDns {
  domain: string;
  mx: boolean;
  spf: 'pass' | 'missing' | 'invalid';
  dmarc: 'pass' | 'missing' | 'invalid';
  issues: string[];
}

export interface AutoSendLimitRow {
  id: string;
  status: 'open' | 'closed';
  campaignId: string | null;
  campaignVersion: number | null;
  templateHash: string | null;
  listId: string | null;
  maxPerDay: number | null;
  maxTotal: number | null;
  openedBy: string;
  usedCount: number;
}

export const core = {
  delegatePreview: (
    ctx: ActionCtx,
    i: { campaignId: string; listId: string; senderIds: string[]; dailyCap: number; maxPeople?: number; samples?: number },
  ) => ctx.run<typeof i, DelegatePreview>('sequence.delegate_preview', i),
  delegate: (ctx: ActionCtx, i: { campaignId: string; autoSendLimitId: string; senderIds: string[]; items: { personId: string }[] }) =>
    ctx.run<typeof i, { results: DelegateResult[] }>('sequence.delegate', i),
  autoSendLimitCheck: (ctx: ActionCtx, i: { autoSendLimitId: string; senderIds: string[] }) =>
    ctx.run<typeof i, AutoSendLimitCheck>('sequence.auto_send_limit_check', i),
  domainDns: (ctx: ActionCtx, domain: string) => ctx.run<{ domain: string }, DomainDns>('sequence.domain_dns', { domain }),
  openAutoSendLimit: (
    ctx: ActionCtx,
    i: { campaignId: string; campaignVersion: number; templateHash: string; listId: string; maxPerDay: number; maxTotal: number },
  ) => ctx.run<typeof i, { autoSendLimitId: string }>('auto_send_limits.open', i),
  closeAutoSendLimit: (ctx: ActionCtx, autoSendLimitId: string) => ctx.run<{ autoSendLimitId: string }, unknown>('auto_send_limits.close', { autoSendLimitId }),
  async autoSendLimit(ctx: ActionCtx, autoSendLimitId: string): Promise<AutoSendLimitRow | null> {
    const { autoSendLimits } = await ctx.run<{ status?: 'open' | 'closed' }, { autoSendLimits: AutoSendLimitRow[] }>('auto_send_limits.list', {});
    return autoSendLimits.find((e) => e.id === autoSendLimitId) ?? null;
  },
};

// ---- core launches (preview and launch are thin wrappers over these) -----------

export interface LaunchReview {
  launchId: string;
  status: 'in_review';
  recipients: number;
  excluded: { reason: string; count: number }[];
  perStep: { position: number; kind: string; ready: number; skipped: number; flagged: number }[];
  flagged: { personId: string; position: number; flag: string }[];
  maxCostMicros: number;
  contentHash: string;
}

export interface LaunchSubmitted {
  launchId: string;
  /** `finished`: nobody was left to write to. */
  status: 'approved' | 'running' | 'finished';
  approvalId: string;
  enrolled: number;
  skipped: { personId: string; reason: string }[];
  autoSendLimitId: string;
  maxTotal: number;
  delegated?: { toolId: string; providerCampaignId: string; handedOff: number; skipped: { personId: string; reason: string }[] };
}

interface LaunchMessage {
  personId: string;
  stepPosition: number;
  channel: string;
  subject: string | null;
  body: string | null;
  state: 'ready' | 'flagged' | 'skipped';
}

export const launches = {
  create: (
    ctx: ActionCtx,
    i: { campaignId: string; target: { listId: string }; senders: { channel: 'email'; via: 'tool'; toolId: string; accountIds: string[] }[]; limits: { maxPerDay: number } },
  ) => ctx.run<typeof i, { launchId: string; included: number; excluded: number }>('campaigns.launches.create', i),
  removeRecipient: (ctx: ActionCtx, launchId: string, personId: string) =>
    ctx.run<{ launchId: string; personId: string }, unknown>('campaigns.launches.remove_recipient', { launchId, personId }),
  review: (ctx: ActionCtx, launchId: string) => ctx.run<{ launchId: string }, LaunchReview>('campaigns.launches.review', { launchId }),
  messages: (ctx: ActionCtx, launchId: string) =>
    ctx.run<{ launchId: string }, { messages: LaunchMessage[]; nextCursor: string | null }>('campaigns.launches.messages', { launchId }),
  submit: (ctx: ActionCtx, i: { launchId: string; contentHash: string; approve?: boolean }) =>
    ctx.run<typeof i, LaunchSubmitted>('campaigns.launches.submit', i),
};

/** The VoyCiv tool id, as core's launches name a tool sender. */
export const VOYCIV_TOOL_ID = 'voyciv';

/** A reviewed draft launch built from the old preview/launch scope. */
export interface LaunchDraft {
  launchId: string;
  review: LaunchReview;
  samples: Expected['samples'];
}

/**
 * Creates a draft launch of `campaignId` to `listId` with VoyCiv (`senderIds`) as the email sender
 * and `dailyCap` as its daily limit, takes out the included people past `maxPeople` (list order),
 * reviews it and reads three recipients' frozen email copy as the samples. Core runs every check:
 * an unsupporting sender is `invalid_input`, excluded people carry core's reasons.
 */
export async function buildLaunch(
  ctx: ActionCtx,
  i: { campaignId: string; listId: string; senderIds: string[]; dailyCap: number; maxPeople?: number },
): Promise<LaunchDraft> {
  const { launchId } = await launches.create(ctx, {
    campaignId: i.campaignId,
    target: { listId: i.listId },
    senders: [{ channel: 'email', via: 'tool', toolId: VOYCIV_TOOL_ID, accountIds: i.senderIds }],
    limits: { maxPerDay: i.dailyCap },
  });
  if (i.maxPeople !== undefined) {
    const r = await ctx.tx.execute<{ person_id: string }>(sql`
      select person_id from public.campaign_launch_recipient where launch_id = ${launchId}::uuid and state = 'included'`);
    const included = new Set(r.rows.map((x) => x.person_id));
    if (included.size > i.maxPeople) {
      const order = (await listMembers(ctx.tx, i.listId)).filter((p) => included.has(p));
      for (const p of [...included].filter((x) => !order.includes(x)).sort()) order.push(p);
      for (const personId of order.slice(i.maxPeople)) await launches.removeRecipient(ctx, launchId, personId);
    }
  }
  const review = await launches.review(ctx, launchId);
  const { messages } = await launches.messages(ctx, launchId);
  const byPerson = new Map<string, { subject: string; text: string }[]>();
  for (const m of messages) {
    if (m.channel !== 'email' || m.state !== 'ready') continue;
    if (!byPerson.has(m.personId) && byPerson.size >= 3) break;
    byPerson.set(m.personId, [...(byPerson.get(m.personId) ?? []), { subject: m.subject ?? '', text: m.body ?? '' }]);
  }
  return { launchId, review, samples: [...byPerson].map(([personId, steps]) => ({ personId, steps })) };
}

/** The campaign's live email steps with the whole days waited before each (for the pace). */
export async function campaignPace(tx: Tx, campaignId: string): Promise<{ waitDays: number }[]> {
  const r = await tx.execute<{ kind: string; wait_hours: number | null }>(sql`
    select s.kind, s.wait_hours from public.campaign_step s join public.campaign c on c.id = s.campaign_id and c.version = s.campaign_version
     where s.campaign_id = ${campaignId}::uuid order by s.position`);
  const out: { waitDays: number }[] = [];
  let hours = 0;
  for (const s of r.rows) {
    if (s.kind === 'wait') hours += s.wait_hours ?? 0;
    else if (s.kind === 'email') {
      out.push({ waitDays: Math.ceil(hours / 24) });
      hours = 0;
    }
  }
  return out;
}

/** The provider context argument; core's capability router builds the real one. */
export const ROUTED = {} as Parameters<SequenceRun['senders']>[0];

export const sequencer = (ctx: ActionCtx) => ctx.capability('sequence.run@1') as Promise<SequenceRun>;

// ---- inputs ---------------------------------------------------------------------------------

export const SenderIds = z.array(z.string().min(1).max(200)).min(1).max(100);

export const Scope = z.object({
  campaignId: z.uuid(),
  listId: z.uuid(),
  senderIds: SenderIds,
  dailyCap: z.number().int().min(1).max(100_000),
});

/** What preview showed and a person approves: counts and three rendered samples. */
export const Expected = z.object({
  eligible: z.number().int().min(0),
  excluded: z.array(z.object({ reason: z.string(), count: z.number().int().min(0) })),
  samples: z.array(z.object({ personId: z.string(), steps: z.array(z.object({ subject: z.string(), text: z.string() })) })).max(10),
});
export type Expected = z.infer<typeof Expected>;

export const expectedOf = (p: Pick<DelegatePreview, 'eligible' | 'excluded' | 'samples'>): Expected => ({
  eligible: p.eligible,
  excluded: p.excluded.map((x) => ({ reason: x.reason, count: x.count })),
  samples: p.samples.map((s) => ({ personId: s.personId, steps: s.steps.map((x) => ({ subject: x.subject, text: x.text })) })),
});

// ---- approval tickets -----------------------------------------------------------------------

/** Lifetime of a launch approval ticket (core's action tickets: 72 h). */
export const APPROVAL_TTL_MS = 72 * 3600_000;

/** Core's canonical JSON (sorted keys, `undefined` dropped), as `registry/idempotency.ts`. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** Core's action-ticket binding (`actionBindingHash`): action id, version and parsed input. */
export const bindingHash = (def: Pick<ActionDef<any, any>, 'id' | 'version'>, input: unknown) =>
  createHash('sha256').update(canonicalJson({ actionId: def.id, version: def.version, input })).digest('hex');

/** A person using the web app or the CLI: the only principal that may approve a launch. */
export const isPerson = (ctx: ActionCtx) => ctx.principal.kind === 'user';

/**
 * True when `ctx` is the execution of a pending ticket this principal is deciding right now
 * (`approvals.decide` stamps decided_by / decided_at on the pending row, then runs the input).
 */
export async function beingDecided(ctx: ActionCtx, def: Pick<ActionDef<any, any>, 'id' | 'version'>, input: unknown): Promise<boolean> {
  const r = await ctx.tx.execute<{ id: string }>(sql`
    select id from public.approval
     where kind = 'action' and status = 'pending' and action_id = ${def.id}
       and decided_by = ${ctx.principal.id} and decided_at is not null and binding_hash = ${bindingHash(def, input)}
     limit 1`);
  return r.rows.length > 0;
}

/**
 * A pending action ticket for `def` with `input`, for a principal core lets through without one
 * (an operator key): the same row and binding core's own tickets carry, plus the reviewer preview
 * (samples, counts, scope). Only a person can decide it into an execution: `approvals.decide`
 * re-runs the stored input as the decider, and these actions refuse any decider but a person.
 * The caller must return normally (not throw) so the ticket commits.
 */
export async function requestApproval(
  ctx: ActionCtx,
  def: Pick<ActionDef<any, any>, 'id' | 'version' | 'title' | 'effects'>,
  input: unknown,
  preview: Record<string, unknown>,
): Promise<{ status: 'approval_required'; approvalId: string; expiresAt: string }> {
  const hash = bindingHash(def, input);
  // As core does: the same principal proposing the same launch while its ticket waits gets that
  // ticket again, also when two calls race. Lookup and insert run under the advisory lock core takes
  // for this binding (registry/approval.ts `pendingTicketFor`: the same key, computed the same way).
  await ctx.tx.execute(sql`
    select pg_advisory_xact_lock(hashtextextended('approval-ticket:' || current_setting('app.workspace_id') || ':' || ${ctx.principal.id} || ':' || ${hash}, 0))`);
  const found = await ctx.tx.execute<{ id: string; expires_at: Date | string }>(sql`
    select id, expires_at from public.approval
     where kind = 'action' and status = 'pending' and requested_by = ${ctx.principal.id} and action_id = ${def.id}
       and binding_hash = ${hash} and decided_at is null and expires_at > ${ctx.now()}
     order by created_at desc
     limit 1`);
  const prior = found.rows[0];
  if (prior) {
    return { status: 'approval_required', approvalId: prior.id, expiresAt: new Date(prior.expires_at).toISOString() };
  }
  const expiresAt = new Date(ctx.now().getTime() + APPROVAL_TTL_MS);
  const r = await ctx.tx.execute<{ id: string }>(sql`
    insert into public.approval (workspace_id, kind, status, requested_by, action_id, input, binding_hash, preview, expires_at)
    values (current_setting('app.workspace_id'), 'action', 'pending', ${ctx.principal.id}, ${def.id}, ${JSON.stringify(input)}::jsonb,
            ${hash}, ${JSON.stringify({ title: def.title, effects: def.effects, version: def.version, ...preview })}::jsonb,
            ${expiresAt})
    returning id`);
  const approvalId = r.rows[0]!.id;
  await ctx.emit('approval.requested', { approvalId, kind: 'action', actionId: def.id });
  return { status: 'approval_required', approvalId, expiresAt: expiresAt.toISOString() };
}

export { isZtr } from '../host.js';

export function personOnly(what: string): ZtrError {
  return new ZtrError('forbidden', `${what} must be approved by a person in the web app; agents and API keys can only propose it`, {
    reason: 'person_approval_required',
  });
}

// ---- senders ---------------------------------------------------------------------------

export interface SenderDns {
  domain: string;
  mx: boolean;
  spf: DomainDns['spf'];
  dmarc: DomainDns['dmarc'];
  dkim: 'unchecked';
  issues: string[];
}

export interface SenderProblem {
  senderId: string;
  address: string | null;
  problem: 'unknown_sender' | 'disconnected' | 'spf' | 'dmarc' | 'dns_unchecked';
  message: string;
}

const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase();

/**
 * Why each chosen sender is not ready, from `voyciv_sender` (filled by `voyciv.senders.sync`):
 * unknown, `disconnected`, or its domain's SPF or DMARC is not `pass`. Each message names the
 * record to fix.
 */
export async function senderProblems(tx: Tx, senderIds: string[]): Promise<SenderProblem[]> {
  const r = await tx.execute<{ upstream_id: string; address: string; state: string; dns: SenderDns | null }>(
    sql`select upstream_id, address, state, dns from tool_voyciv.voyciv_sender`,
  );
  const byId = new Map(r.rows.map((x) => [x.upstream_id, x]));
  const out: SenderProblem[] = [];
  for (const id of [...new Set(senderIds)]) {
    const s = byId.get(id);
    if (!s) {
      out.push({ senderId: id, address: null, problem: 'unknown_sender', message: `Sending account ${id} is not known here; refresh the sending accounts first.` });
      continue;
    }
    if (s.state === 'disconnected') {
      out.push({ senderId: id, address: s.address, problem: 'disconnected', message: `The sending account ${s.address} is disconnected in VoyCiv; reconnect it there.` });
      continue;
    }
    const d = s.dns;
    const domain = d?.domain ?? domainOf(s.address);
    if (!d) {
      out.push({ senderId: id, address: s.address, problem: 'dns_unchecked', message: `The DNS records of ${domain} have not been checked yet; refresh the sending accounts.` });
      continue;
    }
    if (d.spf !== 'pass') {
      out.push({
        senderId: id,
        address: s.address,
        problem: 'spf',
        message: `Fix the SPF record of ${domain}: ${d.spf === 'missing' ? 'add one TXT record starting "v=spf1"' : 'keep exactly one TXT record starting "v=spf1"'}.`,
      });
    }
    if (d.dmarc !== 'pass') {
      out.push({
        senderId: id,
        address: s.address,
        problem: 'dmarc',
        message: `Fix the DMARC record of ${domain}: ${d.dmarc === 'missing' ? 'add a TXT record at _dmarc.' + domain + ' like "v=DMARC1; p=none"' : 'keep exactly one TXT record at _dmarc.' + domain + ' with a p= policy'}.`,
      });
    }
  }
  return out;
}

/** Refuses a launch with `sender_not_ready` (blocked_by_policy) while any chosen sender is not ready. */
export async function assertSendersReady(tx: Tx, senderIds: string[]): Promise<void> {
  const problems = await senderProblems(tx, senderIds);
  if (problems.length === 0) return;
  throw new ZtrError('blocked_by_policy', `sender_not_ready: ${problems.map((p) => p.message).join(' ')}`, {
    reason: 'sender_not_ready',
    senders: problems,
    reasons: problems.map((p) => ({ code: 'sender_not_ready', message: p.message, unblock: p.message })),
  });
}

/** Sum of the chosen senders' daily limits (0 when none is known). */
export async function sendersDailyLimit(tx: Tx, senderIds: string[]): Promise<number> {
  const r = await tx.execute<{ upstream_id: string; daily_limit: number }>(sql`select upstream_id, daily_limit from tool_voyciv.voyciv_sender`);
  const want = new Set(senderIds);
  return r.rows.filter((x) => want.has(x.upstream_id)).reduce((n, x) => n + Math.max(0, x.daily_limit), 0);
}

// ---- launch queries -------------------------------------------------------------------------

/** Members of the list's latest snapshot, in snapshot order (core table, read only). */
export async function listMembers(tx: Tx, listId: string): Promise<string[]> {
  const r = await tx.execute<{ person_ids: string[] }>(sql`
    select person_ids from public.contact_list_snapshot where list_id = ${listId}::uuid order by version desc limit 1`);
  return r.rows[0]?.person_ids ?? [];
}

/** People of `campaignId` that already have a prospect row (handed off, excluded or rejected). */
export async function recordedPeople(tx: Tx, campaignId: string): Promise<Set<string>> {
  const r = await tx.execute<{ person_id: string }>(sql`select person_id from tool_voyciv.voyciv_prospect where campaign_id = ${campaignId}::uuid`);
  return new Set(r.rows.map((x) => x.person_id));
}

/** Per-campaign tallies: handed off and excluded people by reason. */
export async function tallies(tx: Tx, campaignId: string): Promise<{ handedOff: number; excluded: { reason: string; count: number }[] }> {
  const r = await tx.execute<{ state: string; reason: string | null; n: number }>(sql`
    select state, reason, count(*)::int as n from tool_voyciv.voyciv_prospect where campaign_id = ${campaignId}::uuid group by state, reason`);
  let handedOff = 0;
  const excluded = new Map<string, number>();
  for (const x of r.rows) {
    if (x.state === 'excluded' || x.state === 'rejected') excluded.set(x.reason ?? 'excluded', (excluded.get(x.reason ?? 'excluded') ?? 0) + x.n);
    else handedOff += x.n;
  }
  return {
    handedOff,
    excluded: [...excluded.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || (a.reason < b.reason ? -1 : 1)),
  };
}

export async function setCampaignAutoSendLimit(tx: Tx, campaignId: string, autoSendLimitId: string): Promise<void> {
  await tx.execute(sql`update tool_voyciv.voyciv_campaign set auto_send_limit_id = ${autoSendLimitId}::uuid, updated_at = now() where id = ${campaignId}::uuid`);
}

/** Records one hand-off result (state handed_off / excluded / rejected with the reason). */
export function prospectStateOf(r: DelegateResult): { state: 'handed_off' | 'excluded' | 'rejected'; reason: string | null } {
  if (r.handedOff) return { state: 'handed_off', reason: null };
  if (r.reason === 'upstream_rejected') return { state: 'rejected', reason: 'upstream_rejected' };
  return { state: 'excluded', reason: r.reason ?? 'excluded' };
}
