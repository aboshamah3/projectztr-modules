// Shapes shared by the tool: the brief fields, list parsing and the citation drafts carry.
import { z } from 'zod';

/** Lines or `;`/`,`-separated text (as typed in a form) or an array, as a clean list. */
export function toList(v: string | string[] | undefined): string[] {
  const parts = Array.isArray(v) ? v : (v ?? '').split(/\r?\n|;|,/);
  const out: string[] = [];
  for (const p of parts) {
    const t = p.replace(/^\s*[-*•]\s*/, '').trim();
    if (t !== '' && !/^(none|n\/a|-)$/i.test(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

const List = z.union([z.array(z.string()), z.string()]).optional();

/** The brief as stored: the offer (the same shape core drafts are grounded in) plus the audience. */
export const BriefFields = z.object({
  whoWeHelp: z.string().min(1).max(2000),
  problem: z.string().min(1).max(2000),
  outcome: z.string().min(1).max(2000),
  proof: z.array(z.string().min(1).max(1000)).max(20),
  offer: z.string().min(1).max(2000),
  callToAction: z.string().min(1).max(1000),
  tone: z.string().min(1).max(500),
  exclusions: z.array(z.string().min(1).max(1000)).max(20),
  roles: z.array(z.string().min(1).max(200)).max(30),
  industries: z.array(z.string().min(1).max(200)).max(30),
  companySize: z.string().max(200),
  countries: z.array(z.string().min(1).max(100)).max(50),
});
export type BriefFields = z.infer<typeof BriefFields>;

/** Form input: the lists arrive as text. */
export const BriefInput = z.object({
  whoWeHelp: z.string().trim().min(1).max(2000),
  problem: z.string().trim().min(1).max(2000),
  outcome: z.string().trim().min(1).max(2000),
  proof: List,
  offer: z.string().trim().min(1).max(2000),
  callToAction: z.string().trim().min(1).max(1000),
  tone: z.string().trim().max(500).optional(),
  exclusions: List,
  roles: List,
  industries: List,
  companySize: z.string().trim().max(200).optional(),
  countries: List,
});
export type BriefInput = z.infer<typeof BriefInput>;

export const DEFAULT_TONE = 'clear, friendly and brief';

export function fieldsFromInput(i: BriefInput): BriefFields {
  return BriefFields.parse({
    whoWeHelp: i.whoWeHelp,
    problem: i.problem,
    outcome: i.outcome,
    proof: toList(i.proof),
    offer: i.offer,
    callToAction: i.callToAction,
    tone: i.tone && i.tone !== '' ? i.tone : DEFAULT_TONE,
    exclusions: toList(i.exclusions),
    roles: toList(i.roles),
    industries: toList(i.industries),
    companySize: i.companySize ?? '',
    countries: toList(i.countries),
  });
}

/** How a draft cites a brief version in its reasons. */
export const citation = (version: number): string => `brief:v${version}`;

/** The offer part of a brief: what core stores in `public.offer.summary`. */
export function offerSummary(f: BriefFields) {
  const { roles: _r, industries: _i, companySize: _c, countries: _k, ...offer } = f;
  return offer;
}
