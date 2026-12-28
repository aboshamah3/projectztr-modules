// Apify presets for LinkedIn post engagers: the people who commented on, or reacted to,
// one or more LinkedIn posts. Two named store Actors, both logged out ("No cookies or account
// required"): the input carries post URLs and a count, never a cookie, session or login.
// Input fields and the sample dataset rows were read from each Actor's input schema
// (`GET https://api.apify.com/v2/acts/<id>/builds/default`, `actorDefinition.input`) and README on
// 2026-12-08: harvestapi/linkedin-post-comments build 0.0.39, harvestapi/linkedin-post-reactions
// build 0.0.51.
// Each preset binds one Actor, so kind `both` runs the two presets (`presetsForKind`).
import { ZtrError, type PeopleSearchEngagement, type PeopleSearchItem } from '@ztr/sdk';
import { apifyPreset, type ApifyPreset } from '@ztr/sdk/providers/apify';
import { z } from 'zod';
import { person, rec, str } from '../common.js';

export type EngagementKind = 'comments' | 'reactions' | 'both';
export const ENGAGEMENT_KINDS: readonly EngagementKind[] = ['comments', 'reactions', 'both'];

export interface PostEngagersInput {
  /** LinkedIn post URLs (`linkedin.com/posts/…` or `linkedin.com/feed/update/urn:li:…`). */
  postUrls: string[];
  kind: EngagementKind;
  /** The most people one preset run returns across all posts (default 100). */
  limit?: number;
  /** Visit each person's profile: standard profile URL and current company, at extra cost. */
  profileDetails?: boolean;
}

export type EngagersPreset = ApifyPreset<PostEngagersInput, PeopleSearchItem>;

export const DEFAULT_ENGAGERS_LIMIT = 100;
export const MAX_ENGAGERS_LIMIT = 5000;
export const MAX_POSTS = 50;
/** Run limits: at most 15 minutes and $25 of Apify charges per run (the same as the other presets). */
const LIMITS = { timeoutSecs: 900, maxTotalChargeUsd: 25 } as const;

/**
 * The post the test call of an engagers provider reads. It is a well-formed post link, not a real
 * post: the call only has to prove the key can start the work, and a post with no people costs the
 * vendor's minimum.
 */
export const PROBE_POST_URL = 'https://www.linkedin.com/feed/update/urn:li:activity:7000000000000000000/';

const PROFILE_URL = /^https?:\/\/([\w-]+\.)?linkedin\.com\/in\/[^/?#\s]+/i;

const Engagement: z.ZodType<PeopleSearchEngagement> = z.union([
  z.object({ kind: z.literal('comment'), text: z.string().min(1), postUrl: z.string().url() }),
  z.object({ kind: z.literal('reaction'), reactionType: z.string().min(1), postUrl: z.string().url() }),
]);

/** One mapped row: a person with a LinkedIn profile URL and what they did on the post. */
export const EngagerRow: z.ZodType<PeopleSearchItem> = z.object({
  name: z.string().min(1),
  title: z.string().min(1).optional(),
  company: z.string().min(1).optional(),
  linkedinUrl: z.string().regex(PROFILE_URL),
  country: z.string().length(2).optional(),
  engagement: Engagement,
});

function refuse(what: string): never {
  throw new ZtrError('invalid_input', what);
}

/**
 * Checks and normalises the post URLs: https on a linkedin.com host, a post path
 * (`/posts/…` or `/feed/update/urn:li:…`), no comment link. Duplicates are removed.
 */
export function cleanPostUrls(urls: unknown): string[] {
  if (!Array.isArray(urls) || urls.length === 0) refuse('give at least one LinkedIn post URL');
  const out = new Set<string>();
  for (const raw of urls) {
    const s = typeof raw === 'string' ? raw.trim() : '';
    let u: URL | undefined;
    try {
      u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    } catch {
      u = undefined;
    }
    const host = u?.hostname.toLowerCase() ?? '';
    const isLinkedIn = host === 'linkedin.com' || host.endsWith('.linkedin.com');
    const isPost = !!u && (/^\/posts\/[^/]+/.test(u.pathname) || /^\/feed\/update\/urn:li:(activity|ugcPost|share):\d+/.test(u.pathname));
    if (!u || !isLinkedIn || !isPost) refuse(`"${s.slice(0, 200)}" is not a LinkedIn post URL (it looks like linkedin.com/posts/… or linkedin.com/feed/update/urn:li:activity:…)`);
    if (u.searchParams.has('commentUrn')) refuse(`"${s.slice(0, 200)}" links to a comment; give the post URL`);
    u.protocol = 'https:';
    u.hash = '';
    // Share-tracking parameters carry the sharer's member id; the Actor does not need them.
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'rcm', 'trk']) u.searchParams.delete(k);
    out.add(u.toString());
  }
  if (out.size > MAX_POSTS) refuse(`at most ${MAX_POSTS} posts per search`);
  return [...out];
}

/** Per-post `maxItems` for a total of `limit` people over `posts` posts (the Actors count per post; 0 would mean "all"). */
export function perPostMax(limit: number | undefined, posts: number): number {
  const total = typeof limit === 'number' && Number.isFinite(limit) && limit >= 1 ? Math.min(Math.floor(limit), MAX_ENGAGERS_LIMIT) : DEFAULT_ENGAGERS_LIMIT;
  return Math.max(1, Math.ceil(total / Math.max(1, posts)));
}

function mapInput(i: PostEngagersInput): Record<string, unknown> {
  const posts = cleanPostUrls(i.postUrls);
  return {
    posts,
    maxItems: perPostMax(i.limit, posts.length),
    profileScraperMode: i.profileDetails ? 'main' : 'short',
  };
}

/** The post a row belongs to: `postId` is the post's activity id (both README samples). */
function postUrlOf(raw: Record<string, unknown>): string | undefined {
  const id = str(raw.postId);
  if (id && /^\d{6,}$/.test(id)) return `https://www.linkedin.com/feed/update/urn:li:activity:${id}/`;
  // A comment's own URL is the post URL plus `?commentUrn=…`.
  const own = str(raw.linkedinUrl);
  if (own && /^https:\/\/([\w-]+\.)?linkedin\.com\/feed\/update\//i.test(own)) return own.split('?')[0];
  return undefined;
}

/** The person behind a row, from its `actor` object; null for the post's own author and for company pages. */
function engager(raw: Record<string, unknown>): PeopleSearchItem | null {
  const actor = rec(raw.actor);
  if (actor.author === true) return null;
  const position = rec(Array.isArray(actor.currentPosition) ? actor.currentPosition[0] : actor.currentPosition);
  const item = person({
    name: actor.name,
    title: actor.position ?? actor.headline,
    // Only with profile details (the shape of the same vendor's profile rows); never parsed from the headline.
    company: position.companyName ?? actor.companyName,
    linkedinUrl: actor.linkedinUrl,
  });
  return item && PROFILE_URL.test(item.linkedinUrl ?? '') ? item : null;
}

export const postComments: EngagersPreset = apifyPreset({
  id: 'post-comments',
  actorId: 'harvestapi/linkedin-post-comments',
  title: 'People who commented on a LinkedIn post',
  description: 'Everyone who left a comment on the posts you give, with their comment, headline and profile link.',
  priceNote: 'About $2 per 1,000 comments; $0.001 for a post with no comments; $0.002 more per person with profile details.',
  storeUrl: 'https://apify.com/harvestapi/linkedin-post-comments',
  mapInput: (i) => ({ ...mapInput(i), scrapeReplies: false }),
  mapOutput(raw) {
    if (raw.type !== undefined && raw.type !== 'comment') return null;
    const item = engager(raw);
    const text = str(raw.commentary);
    const postUrl = postUrlOf(raw);
    if (!item || !text || !postUrl) return null;
    return { ...item, engagement: { kind: 'comment', text, postUrl } };
  },
  row: EngagerRow,
  limits: LIMITS,
});

export const postReactions: EngagersPreset = apifyPreset({
  id: 'post-reactions',
  actorId: 'harvestapi/linkedin-post-reactions',
  title: 'People who reacted to a LinkedIn post',
  description: 'Everyone who liked or otherwise reacted to the posts you give, with the reaction, headline and profile link.',
  priceNote: 'About $2 per 1,000 reactions; $0.001 for a post with no reactions; $0.002 more per person with profile details.',
  storeUrl: 'https://apify.com/harvestapi/linkedin-post-reactions',
  mapInput,
  mapOutput(raw) {
    const item = engager(raw);
    const reactionType = str(raw.reactionType)?.toUpperCase();
    const postUrl = postUrlOf(raw);
    if (!item || !reactionType || !postUrl) return null;
    return { ...item, engagement: { kind: 'reaction', reactionType, postUrl } };
  },
  row: EngagerRow,
  limits: LIMITS,
});

export const ENGAGERS_PRESETS: readonly EngagersPreset[] = [postComments, postReactions];

/** The presets one search runs: one for comments or reactions, both for `both`. */
export function presetsForKind(kind: unknown): EngagersPreset[] {
  if (kind === 'comments') return [postComments];
  if (kind === 'reactions') return [postReactions];
  if (kind === 'both') return [postComments, postReactions];
  refuse(`kind must be one of: ${ENGAGEMENT_KINDS.join(', ')}`);
}

/** Labels for the preset picker: id, title, description, price note and store page. */
export function engagersPresetChoices(): { id: string; title: string; description: string; priceNote: string; storeUrl: string }[] {
  return ENGAGERS_PRESETS.map(({ id, title, description, priceNote, storeUrl }) => ({ id, title, description, priceNote, storeUrl }));
}

/**
 * Puts back the post URL the person gave when it names the same post (its activity id) as the
 * row's derived `feed/update/urn:li:activity:<id>` URL. A ugcPost URL has another id and keeps
 * the derived URL, which opens the same post.
 */
export function restorePostUrl(item: PeopleSearchItem, postUrls: readonly string[]): PeopleSearchItem {
  const id = item.engagement?.postUrl.match(/urn:li:activity:(\d+)/)?.[1];
  if (!item.engagement || !id) return item;
  const given = postUrls.find((u) => new RegExp(`(activity[:-])${id}(\\D|$)`).test(u));
  return given ? { ...item, engagement: { ...item.engagement, postUrl: given } } : item;
}
