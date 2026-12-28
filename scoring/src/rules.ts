// Pure scoring rules: no I/O, no clock reads. The same facts, settings, offer and signals always give
// the same numbers (the tool-specific determinism test relies on it).

export interface Facts {
  displayName: string | null;
  country: string | null;
  title: string | null;
  orgName: string | null;
  orgDomain: string | null;
  industry: string | null;
  /** Verification state of each email contact point. */
  emailStates: string[];
}

export interface FitSettings {
  targetTitles: string[];
  excludeKeywords: string[];
  targetCountries: string[];
}

export interface OfferLite {
  whoWeHelp: string;
  exclusions: string[];
}

export interface Component {
  group: 'fit' | 'rubric' | 'intent';
  label: string;
  points: number;
  note: string;
}

export interface FitResult {
  score: number;
  excluded: boolean;
  components: Component[];
}

const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'their', 'who', 'are', 'our', 'have', 'help', 'companies',
  'company', 'teams', 'business', 'businesses', 'people', 'small', 'medium', 'large', 'sized', 'into', 'than', 'more',
]);

export function tokens(text: string | null | undefined): string[] {
  if (!text) return [];
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 4 && !STOP.has(t)),
    ),
  ].sort();
}

/** Comma or newline separated list setting -> trimmed lowercase entries. */
export function splitList(v: unknown): string[] {
  if (typeof v !== 'string') return [];
  return v
    .split(/[,\n]/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s !== '');
}

const has = (hay: string, needles: string[]) => needles.some((n) => hay.includes(n));

export function fitRules(f: Facts, s: FitSettings, offer: OfferLite | null): FitResult {
  const c: Component[] = [];
  const add = (label: string, points: number, note: string) => c.push({ group: 'fit', label, points, note });
  const title = (f.title ?? '').toLowerCase();
  const hay = [f.title, f.orgName, f.orgDomain, f.industry].filter(Boolean).join(' ').toLowerCase();

  const excludes = [...s.excludeKeywords, ...(offer?.exclusions ?? []).map((e) => e.toLowerCase().trim()).filter((e) => e !== '' && e.length <= 60)];
  const hit = excludes.find((e) => hay.includes(e));
  if (hit) {
    add('Excluded', 0, `matches the exclusion "${hit}"`);
    return { score: 0, excluded: true, components: c };
  }

  if (s.targetTitles.length > 0) {
    add('Title matches target', has(title, s.targetTitles) ? 30 : 0, has(title, s.targetTitles) ? 'title fits the target roles' : 'title is not a target role');
  }
  if (offer) {
    const want = tokens(offer.whoWeHelp);
    const got = new Set(tokens(hay));
    const overlap = want.filter((t) => got.has(t));
    add('Matches who you help', overlap.length > 0 ? 20 : 0, overlap.length > 0 ? `shares: ${overlap.slice(0, 5).join(', ')}` : 'no overlap with your offer');
  }
  add('Has a company', f.orgName ? 10 : 0, f.orgName ? 'company known' : 'no company yet');
  add('Has a job title', f.title ? 10 : 0, f.title ? 'title known' : 'no title yet');
  const best = f.emailStates.includes('valid') ? 'valid' : f.emailStates.some((x) => x !== 'invalid') ? 'unchecked' : f.emailStates.length > 0 ? 'invalid' : 'none';
  add('Reachable by email', best === 'valid' ? 20 : best === 'unchecked' ? 10 : 0, `email: ${best}`);
  if (s.targetCountries.length > 0) {
    const ok = f.country !== null && s.targetCountries.includes(f.country.toLowerCase());
    add('Country matches target', ok ? 15 : 0, ok ? 'in a target country' : 'outside the target countries');
  }
  const sum = c.reduce((a, x) => a + x.points, 0);
  const max = (s.targetTitles.length > 0 ? 30 : 0) + (offer ? 20 : 0) + 10 + 10 + 20 + (s.targetCountries.length > 0 ? 15 : 0);
  return { score: Math.min(100, Math.round((sum / max) * 100)), excluded: false, components: c };
}

/** One prospect's facts as a source lists them (`ProspectRow.facts`, plus `name`). */
export type CandidateFacts = Record<string, string | number | null | undefined>;

/**
 * The facts an estimate needs before it gives a number: the title, the company and the industry
 * always (the role and "who you help" rules and the exclusions read them), and the country when
 * target countries are set. Without one of them the estimate would be a guess, so there is none.
 */
export function neededFacts(s: FitSettings): string[] {
  return ['title', 'company', 'industry', ...(s.targetCountries.length > 0 ? ['country'] : [])];
}

const factText = (v: string | number | null | undefined): string | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, 300) : null;
};

/** A candidate's facts in the rules' shape. A prospect has no checked email yet, so no email states. */
export function candidateFacts(c: CandidateFacts): Facts {
  return {
    displayName: factText(c.name),
    country: factText(c.country),
    title: factText(c.title),
    orgName: factText(c.company),
    orgDomain: factText(c.domain),
    industry: factText(c.industry),
    emailStates: [],
  };
}

/**
 * The estimated fit of a prospect before it is saved: exactly the rules part of `score_person`'s
 * fit for the same facts, or `null` with the facts that are missing. No AI rubric, no guess.
 */
export function estimateFit(c: CandidateFacts, s: FitSettings, offer: OfferLite | null): { fit: number | null; missing: string[] } {
  const missing = neededFacts(s).filter((k) => factText(c[k]) === null);
  if (missing.length > 0) return { fit: null, missing };
  return { fit: fitRules(candidateFacts(c), s, offer).score, missing: [] };
}

export interface SignalLite {
  kind: string;
  weight: number;
  observedAt: Date;
}

/** A signal older than this many days stops counting toward intent (the `intent-signals` window). */
export const SIGNAL_WINDOW_DAYS = 90;

/** Intent: each signal's weight halves every `halfLifeDays`; signals older than 90 days are ignored; summed, capped at 100. */
export function intentRules(signals: SignalLite[], now: Date, halfLifeDays: number): { score: number; components: Component[] } {
  const byKind = new Map<string, { points: number; n: number }>();
  for (const x of signals) {
    const ageDays = Math.max(0, (now.getTime() - x.observedAt.getTime()) / 86_400_000);
    if (ageDays > SIGNAL_WINDOW_DAYS) continue;
    const p = x.weight * Math.pow(0.5, ageDays / Math.max(1, halfLifeDays));
    const cur = byKind.get(x.kind) ?? { points: 0, n: 0 };
    byKind.set(x.kind, { points: cur.points + p, n: cur.n + 1 });
  }
  const components: Component[] = [...byKind.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, v]) => ({ group: 'intent', label: kind, points: Math.round(v.points), note: `${v.n} signal${v.n === 1 ? '' : 's'}` }));
  const total = [...byKind.values()].reduce((a, v) => a + v.points, 0);
  return { score: Math.min(100, Math.round(total)), components };
}

/** Rules fit blended with the AI rubric when one exists (60/40). */
export function blendFit(rulesFit: number, rubric: number | null, excluded: boolean): number {
  if (excluded) return 0;
  return rubric === null ? rulesFit : Math.round(rulesFit * 0.6 + rubric * 0.4);
}

export function band(fit: number, intent: number): 'hot' | 'warm' | 'cold' {
  if (fit >= 70 && intent >= 30) return 'hot';
  if (fit >= 70 || fit >= 40 && intent >= 30) return 'warm';
  return 'cold';
}
