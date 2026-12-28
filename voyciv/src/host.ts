// Typed calls to core's sequencing host actions (apps/core/src/actions/sequence.ts) for the
// tool's background jobs (sync, removals). Jobs call them directly through `ctx.run`.
//
// By design (in core: apps/core/src/registry/approval.ts), core runs exactly
// `sequence.dispatch_update`, `sequence.record_reply` and `sequence.cancel_delegated` without an
// approval for the system principal of the tool that owns the campaign (the workspace's active
// `sequence.run@1` provider). A job of a tool that does not own it gets `forbidden`. Should core
// still answer `approval_required` (a call outside that exemption), these wrappers turn it into a
// non-retryable `forbidden` with reason `not_exempt` and the job rethrows, so its transaction
// (with the approval ticket core inserted into it) rolls back instead of piling up approvals.
// Sending and spend never go through here: `sequence.delegate` needs a human-approved auto-send limit.
import { ZtrError, type ActionCtx } from '@ztr/sdk';

export const HOST_ACTIONS = ['sequence.dispatch_update', 'sequence.record_reply', 'sequence.cancel_delegated'] as const;
export type HostAction = (typeof HOST_ACTIONS)[number];

export interface DispatchUpdateInput {
  campaignId: string;
  enrolmentId: string;
  stepIndex: number;
  state: 'accepted' | 'bounced' | 'failed' | 'cancelled';
  at?: Date | string;
  messageId?: string;
  hard?: boolean;
  reason?: string;
}
export interface DispatchUpdateOutput {
  dispatchId: string;
  state: string;
  changed: boolean;
}
export interface RecordReplyInput {
  campaignId: string;
  enrolmentId: string;
  stepIndex?: number;
  at?: Date | string;
  message: { subject?: string; text?: string; html?: string; messageId?: string; inReplyTo?: string };
}
export interface RecordReplyOutput {
  conversationId: string;
  messageId: string | null;
  duplicate: boolean;
}
export interface CancelDelegatedInput {
  enrolmentId: string;
  reason?: string;
  /** The person unsubscribed at the upstream: core also records a permission withdrawal (and suppresses the address). */
  unsubscribed?: boolean;
}
export interface CancelDelegatedOutput {
  cancelled: number;
  dispatchIds: string[];
}

export const NOT_EXEMPT_MESSAGE = 'core asked for an approval to record a VoyCiv outcome; background jobs never create approvals';
/** @deprecated The earlier name of `NOT_EXEMPT_MESSAGE` (kept for callers written before the core exemption). */
export const EXEMPTION_MISSING_MESSAGE = NOT_EXEMPT_MESSAGE;

/**
 * An error with a ZtrError's shape. Use this, not `instanceof ZtrError`, for errors from core (`ctx.run`,
 * `ctx.capability`): the packed tool bundles its own `@ztr/sdk`, so core's ZtrError is another class.
 */
export const isZtr = (e: unknown): e is { code: string; message: string } =>
  typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string';

async function call<I, O>(ctx: ActionCtx, id: HostAction, input: I): Promise<O> {
  try {
    return await ctx.run<I, O>(id, input);
  } catch (err) {
    if (isZtr(err) && err.code === 'approval_required') {
      throw new ZtrError('forbidden', NOT_EXEMPT_MESSAGE, { reason: 'not_exempt', action: id });
    }
    throw err;
  }
}

/**
 * True when core says that the enrolment's steps are not this tool's. Core has none of them after an approval whose
 * answer was lost, and asking again changes nothing.
 */
export const stepsUnknown = (err: unknown): boolean => {
  const e = err as { code?: unknown; details?: { reason?: unknown } | null } | null | undefined;
  return e?.code === 'forbidden' && e.details?.reason === 'not_campaign_owner';
};

export const host = {
  dispatchUpdate: (ctx: ActionCtx, i: DispatchUpdateInput) => call<DispatchUpdateInput, DispatchUpdateOutput>(ctx, 'sequence.dispatch_update', i),
  recordReply: (ctx: ActionCtx, i: RecordReplyInput) => call<RecordReplyInput, RecordReplyOutput>(ctx, 'sequence.record_reply', i),
  cancelDelegated: (ctx: ActionCtx, i: CancelDelegatedInput) => call<CancelDelegatedInput, CancelDelegatedOutput>(ctx, 'sequence.cancel_delegated', i),
};
