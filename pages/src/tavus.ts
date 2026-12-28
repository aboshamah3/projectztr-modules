// The `tavus` provider (mode `api`, alternative, not recommended): personal AI videos for the
// template's Video block. Every call goes through `ctx.fetch` (egress: tavusapi.com) with the
// `x-api-key` header via `jsonApi`; a missing key raises `needs_key` before any request.
// The API shape (POST /v2/videos, GET /v2/videos/{id}, GET /v2/replicas, which Tavus keeps as another
// name of /v2/faces) is from the vendor docs, read 2026-12-25.
import { z } from 'zod';
import { ZtrError, jsonApi, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';

export const TAVUS_ID = 'tavus';
export const TAVUS_BASE = 'https://tavusapi.com/v2';

const api = (ctx: ProviderCtx) => jsonApi(ctx, { base: TAVUS_BASE, auth: { type: 'header', name: 'x-api-key' }, label: 'Tavus' });

/**
 * About 2 minutes of speech at a slow 700 characters a minute. Tavus charges by the minute and takes no
 * limit, so the length of the script is what keeps one video at `pricing.default` ($2).
 */
export const MAX_SCRIPT_CHARS = 1400;

export const TavusVideoInput = z.object({
  replicaId: z.string().min(1).max(100),
  script: z.string().min(1).max(MAX_SCRIPT_CHARS),
  name: z.string().max(200).optional(),
});
export type TavusVideoInput = z.infer<typeof TavusVideoInput>;

/** A refusal in words for the card: what is wrong and what to do next, never the key. */
function plainRefusal(err: unknown): never {
  const details = err instanceof ZtrError ? ((err.details ?? {}) as { status?: unknown }) : {};
  const { status } = details;
  if (status === 401 || status === 403) throw new ZtrError('invalid_credentials', `Tavus did not accept the API key (HTTP ${status}): enter a working key for Tavus`, details);
  if (status === 402) throw new ZtrError('quota_exhausted', 'the Tavus account has no credit left (HTTP 402): add credit or change the plan at Tavus', { ...details, reason: 'provider_credit' });
  if (status === 429) throw new ZtrError('throttled', 'Tavus is getting too many requests (HTTP 429): wait a minute and try again, or check what your Tavus plan allows', details);
  throw err;
}

export interface TavusVideo {
  videoId: string;
  status: 'queued' | 'generating' | 'ready' | 'error' | 'deleted';
  hostedUrl: string | null;
}

const VideoBody = z.object({
  video_id: z.string().min(1),
  status: z.string().optional(),
  hosted_url: z.string().nullish(),
});

const STATUSES = new Set(['queued', 'generating', 'ready', 'error', 'deleted']);

function toVideo(body: unknown): TavusVideo {
  const r = VideoBody.safeParse(body);
  if (!r.success) throw new ZtrError('unavailable', 'Tavus returned an unexpected answer');
  const status = (r.data.status && STATUSES.has(r.data.status) ? r.data.status : 'queued') as TavusVideo['status'];
  const hosted = r.data.hosted_url && /^https:\/\//.test(r.data.hosted_url) ? r.data.hosted_url : null;
  return { videoId: r.data.video_id, status, hostedUrl: hosted };
}

/** Starts one personal video; reports one `video` unit (Tavus's answers name no cost and no length). */
export async function tavusCreateVideo(ctx: ProviderCtx, input: TavusVideoInput): Promise<TavusVideo> {
  const i = TavusVideoInput.parse(input);
  const body = await api(ctx)
    .post('/videos', {
      replica_id: i.replicaId,
      script: i.script,
      ...(i.name ? { video_name: i.name } : {}),
    })
    .catch(plainRefusal);
  const v = toVideo(body);
  await ctx.usage({ costMicros: 0, units: 1, unit: 'video' });
  return v;
}

/** Reads a video's status and hosted URL (free; no usage reported). */
export async function tavusVideoStatus(ctx: ProviderCtx, videoId: string): Promise<TavusVideo> {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(videoId)) throw new ZtrError('invalid_input', 'invalid Tavus video id');
  return toVideo(await api(ctx).get(`/videos/${videoId}`).catch(plainRefusal));
}

export function tavusProvider(): ProviderImpl {
  return {
    async check(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: 'Tavus API key is not configured' };
      try {
        await api(ctx).get('/replicas', { query: { limit: 1 } }).catch(plainRefusal);
        return { ok: true };
      } catch (err) {
        if (err instanceof ZtrError) return { ok: false, message: err.message };
        throw err;
      }
    },
    capabilities: {},
  };
}
