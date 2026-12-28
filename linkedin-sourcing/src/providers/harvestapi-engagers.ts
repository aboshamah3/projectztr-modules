// HarvestAPI direct API for LinkedIn post engagers (second provider next to the Apify
// presets): the people who commented on, or reacted to, LinkedIn posts. Logged out: the API takes
// a post URL and the account's API key, never a LinkedIn cookie, session or login.
// Bright Data was checked first and offers no per-person comments or reactions (its LinkedIn posts
// scraper returns counts and a few top comments only).
// API shapes read on 2026-12-08 from https://docs.harvestapi.io (OpenAPI `GET /linkedin/post-comments`,
// `GET /linkedin/post-reactions`, `GET /users/my-api-user`; auth header `X-API-Key`; base
// https://api.harvestapi.io). The API answers synchronously, a page at a time, so a "run" here is a
// cursor kept in `ctx.store`: each `status` poll reads one page of one post and returns its people.
// Output is the same `PeopleSearchItem` + `engagement` shape the Apify presets give (apify-engagers.ts).
import { randomUUID } from 'node:crypto';
import { ZtrError, type AsyncCapability, type PeopleSearchItem, type ProviderCtx, type ProviderImpl } from '@ztr/sdk';
import { person, plainApi, rec, requireKey, str } from '../common.js';
import { EngagerRow, PROBE_POST_URL, cleanPostUrls, perPostMax, type EngagementKind, type PostEngagersInput } from './apify-engagers.js';

export const HARVESTAPI_ID = 'harvestapi';
export const HARVESTAPI_BASE = 'https://api.harvestapi.io';
export const HARVESTAPI_EGRESS = ['api.harvestapi.io'] as const;
/** Where the owner creates a key (dashboard, "API keys"). */
export const HARVESTAPI_SIGNUP_URL = 'https://harvestapi.io/admin/api-keys';
/**
 * The direct API has no "visit each profile" switch on these endpoints: `profileDetails` is
 * ignored, rows carry no company, and reaction rows keep LinkedIn's member-id profile URLs
 * (`/in/ACoAA…`, vendor docs "Profile URL format note").
 */
export const HARVESTAPI_SUPPORTS_PROFILE_DETAILS = false;
/**
 * What HarvestAPI charges for one page of comments or reactions on its smallest plans (Free and
 * Starter; larger plans pay $0.0032 to $0.002), and the people on a page: "50-100 items per
 * page/request". Read on 2026-12-25 from the plans the vendor's home page shows. The answer names
 * no cost.
 */
export const HARVESTAPI_PRICE = { perRequestUsd: 0.004, perPage: 50 } as const;
/** Safety stop: the most pages one post is read for, per kind. */
export const MAX_PAGES_PER_POST = 100;

const LABEL = 'HarvestAPI';
const JOB_PREFIX = 'harvestapi-engagers:';
const PROFILE_URL = /^https?:\/\/([\w-]+\.)?linkedin\.com\/in\/[^/?#\s]+/i;

type Task = { kind: 'comments' | 'reactions'; post: string };

/** The cursor of one engagers search, kept in `ctx.store` under the job id. */
interface JobState {
  tasks: Task[];
  perPost: number;
  /** Index of the task being read. */
  task: number;
  /** Next page of that task (1-based). */
  page: number;
  /** People taken from that task so far. */
  taken: number;
  paginationToken?: string;
  /** Offset the next poll is expected at, and the answer of the last poll (a repeated poll gets it again). */
  offset: number;
  last?: { offset: number; items: PeopleSearchItem[]; nextOffset: number; done: boolean };
  cancelled?: boolean;
  dropped: number;
}

const api = (ctx: ProviderCtx, baseUrl: string) =>
  plainApi(ctx, { base: baseUrl, auth: { type: 'header', name: 'X-API-Key' }, label: LABEL }, 'top up your account at HarvestAPI');

function kindsOf(kind: unknown): Task['kind'][] {
  if (kind === 'comments') return ['comments'];
  if (kind === 'reactions') return ['reactions'];
  if (kind === 'both') return ['comments', 'reactions'];
  throw new ZtrError('invalid_input', `kind must be one of: comments, reactions, both`);
}

/** The post a row belongs to: `postId` is the post's id (activity id in the vendor samples). */
function postUrlOf(raw: Record<string, unknown>): string | undefined {
  const id = str(raw.postId);
  if (id && /^\d{6,}$/.test(id)) return `https://www.linkedin.com/feed/update/urn:li:activity:${id}/`;
  const own = str(raw.linkedinUrl);
  if (own && /^https:\/\/([\w-]+\.)?linkedin\.com\/feed\/update\//i.test(own)) return own.split('?')[0];
  return undefined;
}

function engager(raw: Record<string, unknown>): PeopleSearchItem | null {
  const actor = rec(raw.actor);
  if (actor.author === true) return null;
  const item = person({ name: actor.name, title: actor.position, linkedinUrl: actor.linkedinUrl });
  return item && PROFILE_URL.test(item.linkedinUrl ?? '') ? item : null;
}

/** Maps one `PostComment` element; null for the post's author, company pages and rows without text. */
export function mapComment(raw: Record<string, unknown>): PeopleSearchItem | null {
  const item = engager(raw);
  const text = str(raw.commentary);
  const postUrl = postUrlOf(raw);
  if (!item || !text || !postUrl) return null;
  return { ...item, engagement: { kind: 'comment', text, postUrl } };
}

/** Maps one `PostReaction` element. */
export function mapReaction(raw: Record<string, unknown>): PeopleSearchItem | null {
  const item = engager(raw);
  const reactionType = str(raw.reactionType)?.toUpperCase();
  const postUrl = postUrlOf(raw);
  if (!item || !reactionType || !postUrl) return null;
  return { ...item, engagement: { kind: 'reaction', reactionType, postUrl } };
}

function checkRow(mapped: PeopleSearchItem | null): PeopleSearchItem | null {
  if (!mapped) return null;
  const parsed = EngagerRow.safeParse(mapped);
  return parsed.success ? parsed.data : null;
}

/** Reads one page body; anything but `{ elements: [...] }` is a malformed answer. */
function readPage(body: unknown): { elements: Record<string, unknown>[]; hasNext: boolean; token?: string } {
  const b = rec(body);
  if (!Array.isArray(b.elements)) throw new ZtrError('unavailable', `${LABEL} returned an unexpected answer`);
  const p = rec(b.pagination);
  const pageNumber = typeof p.pageNumber === 'number' ? p.pageNumber : undefined;
  const totalPages = typeof p.totalPages === 'number' ? p.totalPages : undefined;
  let hasNext: boolean;
  if (typeof p.hasNextPage === 'boolean') hasNext = p.hasNextPage;
  else if (pageNumber !== undefined && totalPages !== undefined && totalPages > 0) hasNext = pageNumber < totalPages;
  else hasNext = false;
  const token = str(p.paginationToken);
  return { elements: b.elements.map(rec), hasNext: hasNext && b.elements.length > 0, ...(token ? { token } : {}) };
}

const jobKey = (id: string) => `${JOB_PREFIX}${id}`;

async function loadJob(ctx: ProviderCtx, id: string): Promise<JobState> {
  const s = await ctx.store.get(jobKey(id));
  if (!s || typeof s !== 'object' || !Array.isArray((s as JobState).tasks)) throw new ZtrError('not_found', `${LABEL} search ${id.slice(0, 80)} not found`);
  return s as JobState;
}

export interface HarvestApiEngagersOptions {
  /** API origin (default https://api.harvestapi.io). */
  baseUrl?: string;
}

export interface HarvestApiEngagers {
  capability: AsyncCapability<PostEngagersInput, PeopleSearchItem>;
  /** Rows dropped by the mapper or the row check in the given search. */
  droppedRows(ctx: ProviderCtx, externalId: string): Promise<number>;
}

/**
 * Post engagers over HarvestAPI's direct API. `start` checks the input and saves the cursor (no
 * request yet); each `status` poll reads one page (`GET /linkedin/post-comments` or
 * `/linkedin/post-reactions` with `post` and `page`) and returns the people on it; the search
 * succeeds after the last page of the last post. `limit` is split per post as in the Apify presets.
 */
export function createHarvestApiEngagers(o: HarvestApiEngagersOptions = {}): HarvestApiEngagers {
  const base = o.baseUrl ?? HARVESTAPI_BASE;

  const capability: AsyncCapability<PostEngagersInput, PeopleSearchItem> = {
    async start(ctx, i) {
      await requireKey(ctx, LABEL);
      const posts = cleanPostUrls(i.postUrls);
      const kinds = kindsOf(i.kind as EngagementKind);
      const tasks: Task[] = kinds.flatMap((kind) => posts.map((post) => ({ kind, post })));
      const id = randomUUID();
      const state: JobState = { tasks, perPost: perPostMax(i.limit, posts.length), task: 0, page: 1, taken: 0, offset: 0, dropped: 0 };
      await ctx.store.set(jobKey(id), state);
      return { externalId: id };
    },

    async status(ctx, externalId, { offset, limit }) {
      await requireKey(ctx, LABEL);
      const s = await loadJob(ctx, externalId);
      const answer = (items: PeopleSearchItem[], nextOffset: number, done: boolean) => ({
        state: s.cancelled ? ('cancelled' as const) : done ? ('succeeded' as const) : ('running' as const),
        items,
        nextOffset,
        costMicros: 0,
      });
      if (s.cancelled) return answer([], offset, true);
      // The same poll again (core retried): give the same page, read nothing new.
      if (s.last && offset === s.last.offset && offset !== s.offset) return answer(s.last.items, s.last.nextOffset, s.last.done);
      if (s.task >= s.tasks.length) return answer([], offset, true);
      if (limit <= 0) return answer([], offset, false);

      const t = s.tasks[s.task]!;
      const path = t.kind === 'comments' ? '/linkedin/post-comments' : '/linkedin/post-reactions';
      const query: Record<string, string | number> = { post: t.post, page: s.page };
      // `relevance` (the default) needs a token from page 2 on; `date` reads every page by number.
      if (t.kind === 'comments') {
        query.sortBy = 'date';
        if (s.paginationToken) query.paginationToken = s.paginationToken;
      }
      const page = readPage(await api(ctx, base).get(path, { query }));
      await ctx.usage({ costMicros: 0, units: 1, unit: 'requests' });

      const items: PeopleSearchItem[] = [];
      const room = Math.min(limit, s.perPost - s.taken);
      for (const raw of page.elements) {
        const row = checkRow(t.kind === 'comments' ? mapComment(raw) : mapReaction(raw));
        if (!row) {
          s.dropped += 1;
          continue;
        }
        if (items.length < room) items.push(row);
      }
      s.taken += items.length;
      const taskDone = !page.hasNext || s.taken >= s.perPost || s.page >= MAX_PAGES_PER_POST;
      if (taskDone) {
        s.task += 1;
        s.page = 1;
        s.taken = 0;
        delete s.paginationToken;
      } else {
        s.page += 1;
        if (page.token) s.paginationToken = page.token;
        else delete s.paginationToken;
      }
      const done = s.task >= s.tasks.length;
      const nextOffset = offset + items.length;
      s.last = { offset, items, nextOffset, done };
      s.offset = nextOffset;
      await ctx.store.set(jobKey(externalId), s);
      return answer(items, nextOffset, done);
    },

    async cancel(ctx, externalId) {
      const s = await loadJob(ctx, externalId);
      s.cancelled = true;
      await ctx.store.set(jobKey(externalId), s);
    },
  };

  return {
    capability,
    async droppedRows(ctx, externalId) {
      return (await loadJob(ctx, externalId)).dropped;
    },
  };
}

/** Health check: `GET /users/my-api-user` answers 200 for a valid key. */
export async function checkHarvestApi(ctx: ProviderCtx, o: HarvestApiEngagersOptions = {}): ReturnType<ProviderImpl['check']> {
  if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} API key is not set` };
  try {
    await api(ctx, o.baseUrl ?? HARVESTAPI_BASE).get('/users/my-api-user');
    return { ok: true };
  } catch (err) {
    if (err instanceof ZtrError) return { ok: false, message: err.message };
    throw err;
  }
}

/** Most the HarvestAPI test call may cost, in micro-USD: one request. */
export const HARVESTAPI_PROBE_MAX_MICROS = Math.round(HARVESTAPI_PRICE.perRequestUsd * 1_000_000);

/**
 * The test call: read the first page of reactions of one post (`GET /linkedin/post-reactions`),
 * which the vendor bills as one request. A
 * refusal of the sample post itself (not found or invalid input) still shows the key was accepted
 * and reached the endpoint; a bad key, an empty balance or a vendor outage fails.
 */
export function harvestApiProbe(o: HarvestApiEngagersOptions = {}): NonNullable<ProviderImpl['probe']> {
  return {
    cost: { maxMicros: HARVESTAPI_PROBE_MAX_MICROS, basis: 'one HarvestAPI request: one page of one post' },
    async run(ctx) {
      if (!(await ctx.secret())) return { ok: false, message: `the ${LABEL} API key is not set` };
      try {
        readPage(await api(ctx, o.baseUrl ?? HARVESTAPI_BASE).get('/linkedin/post-reactions', { query: { post: PROBE_POST_URL, page: 1 } }));
        await ctx.usage({ costMicros: 0, units: 1, unit: 'probe' });
        return { ok: true, message: `${LABEL} answered the test read` };
      } catch (err) {
        if (!(err instanceof ZtrError)) throw err;
        if (err.code === 'not_found' || err.code === 'invalid_input') return { ok: true, message: `${LABEL} accepted the key (it did not accept the sample post, which is fine)` };
        return { ok: false, message: err.message };
      }
    },
  };
}
