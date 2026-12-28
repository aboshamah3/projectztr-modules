// Apify presets of the b2b-databases tool: named lead-database Actors from the Apify store.
// The person picks a preset by name; there is no free Actor id. Each preset maps our people-search
// filters (`PeopleSearchFilters`, the count action's input) to the Actor's own input, and one dataset
// row to a `PeopleSearchItem` checked by `row`. Input fields and dataset fields were read from each
// Actor's current input schema, dataset schema and README (Apify API `/v2/acts/<id>/builds/default`
// and the store page) on 2026-12-08.
// A filter an Actor cannot apply is refused with `invalid_input` before any request, never dropped
// silently. None of these Actors can count an audience for free: `count` is not available.
import { ZtrError, type PeopleSearchFilters, type PeopleSearchItem } from '@ztr/sdk';
import { apifyPreset, type ApifyPreset } from '@ztr/sdk/providers/apify';
import { z } from 'zod';
import { DEFAULT_APIFY_PRESET_ID, clean, industryKey, person, rec, str } from '../common.js';
import { INDUSTRIES } from '../filter-choices.js';
import { APIFY_PRICE, APIFY_START_MAX_USD } from '../prices.js';

/** One mapped row: the same shape every people-search provider returns. */
export const PeopleRow: z.ZodType<PeopleSearchItem> = z.object({
  name: z.string().min(1),
  title: z.string().min(1).optional(),
  company: z.string().min(1).optional(),
  domain: z.string().min(3).optional(),
  linkedinUrl: z.string().url().optional(),
  country: z.string().min(2).optional(),
});

export type PeoplePreset = ApifyPreset<PeopleSearchFilters, PeopleSearchItem>;

/** Records one search fetches when the caller names no limit. */
export const DEFAULT_PRESET_LIMIT = 100;
/** No preset can size an audience without a paid run: `count` is only the most a run may fetch. */
export const APIFY_COUNT_AVAILABLE = false;
/** Run limits shared by every preset: at most 15 minutes and $25 of Apify charges per run, held from the start. */
const LIMITS = { timeoutSecs: 900, maxTotalChargeUsd: APIFY_START_MAX_USD, startPriceUsd: APIFY_START_MAX_USD } as const;

const limitOf = (f: PeopleSearchFilters): number => (typeof f.limit === 'number' && f.limit >= 1 ? Math.floor(f.limit) : DEFAULT_PRESET_LIMIT);
const key = (s: string): string => s.trim().toLowerCase().replace(/[\s_-]+/g, ' ');

function refuse(preset: string, what: string): never {
  throw new ZtrError('invalid_input', `${preset}: ${what}`);
}

/** Maps each value through `table` (keys in `key()` form); an unknown value is refused. */
function pick(preset: string, label: string, values: string[], table: Record<string, string>): string[] {
  const out = new Set<string>();
  for (const v of values) {
    const hit = table[key(v)];
    if (!hit) refuse(preset, `${label} "${v}" is not one it can search by (it takes: ${[...new Set(Object.values(table))].join(', ')})`);
    out.add(hit);
  }
  return [...out];
}

// --- Countries -------------------------------------------------------------------------------

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

/** `GB` → `United Kingdom`; `&` spelled `and`. Throws invalid_input for anything but a known two-letter code. */
export function countryName(preset: string, code: string, overrides: Record<string, string> = {}): string {
  const c = code.trim().toUpperCase();
  if (overrides[c]) return overrides[c];
  let name: string | undefined;
  try {
    name = /^[A-Z]{2}$/.test(c) ? regionNames.of(c) : undefined;
  } catch {
    name = undefined;
  }
  if (!name || name === c) refuse(preset, `"${code}" is not a two-letter country code`);
  return name.replace(/ & /g, ' and ');
}

// Spellings the Actors' country lists use where they differ from the standard English name
// (checked against each Actor's input-schema enum on 2026-12-08).
const LEADS_FINDER_COUNTRIES: Record<string, string> = {
  BS: 'the bahamas',
  CD: 'democratic republic of the congo',
  CG: 'republic of the congo',
  CI: "côte d'ivoire",
  CZ: 'czech republic',
  HK: 'hong kong',
  MK: 'macedonia (fyrom)',
  MM: 'myanmar',
  MO: 'macau',
  SZ: 'swaziland',
  TR: 'turkey',
};
const LEADS_SCRAPER_COUNTRIES: Record<string, string> = {
  BN: 'Brunei Darussalam',
  CD: 'Congo DR',
  CG: 'Congo',
  CI: "Côte d'Ivoire",
  CZ: 'Czech Republic',
  GM: 'The Gambia',
  HK: 'Hong Kong',
  MM: 'Myanmar',
  MO: 'Macao',
  PS: 'Palestine',
  TR: 'Turkey',
};

// --- Industries ------------------------------------------------------------------------------

/**
 * The industry words of an Actor by `industryKey`. Both Actors list the form's industries with `&` for
 * "and" and "Nonprofit" in one word (their input schemas, read 2026-12-25); `own` names the ones they
 * write differently, `also` the ones the form does not have.
 */
function industryTable(word: (v: string) => string, own: Record<string, string>, also: string[]): Map<string, string> {
  const pairs = INDUSTRIES.map((c) => String(c.value)).map((v) => [v, own[v] ?? word(v.replace(/ and /g, ' & ').replace('Non-Profit', 'Nonprofit'))] as const);
  return new Map([...pairs.flatMap(([v, w]) => [[industryKey(w), w], [industryKey(v), w]] as const), ...also.map((w) => [industryKey(w), w] as const)]);
}
const LF_INDUSTRY = industryTable((v) => v.toLowerCase(), {}, ['agriculture']);
const LS_INDUSTRY = industryTable((v) => v, { 'Glass, Ceramics & Concrete': 'Glass', 'Health, Wellness and Fitness': 'Health', 'Leisure, Travel & Tourism': 'Leisure' }, ['Agriculture', 'eBusiness Software', 'Other', 'Professional Services software', 'Rentals/Leasing', 'Services', 'Specialty']);

/** Each industry in the Actor's word; one it does not list is refused: Apify refuses the whole run for it. */
function industryWords(preset: string, values: string[], table: Map<string, string>): string[] {
  const out = values.map((v) => table.get(industryKey(v)) ?? refuse(preset, `industry "${v}" is not one it can search by: remove it, or put it in the keywords instead`));
  return [...new Set(out)];
}

// --- Company size ----------------------------------------------------------------------------

/** `11-50` → [11, 50]; `10001+` → [10001, ∞). Null when it is not a range. */
export function parseRange(r: string): [number, number] | null {
  const s = r.replace(/[\s,]/g, '');
  const plus = /^(\d+)\+$/.exec(s);
  if (plus) return [Number(plus[1]), Number.POSITIVE_INFINITY];
  const m = /^(\d+)-(\d+)$/.exec(s);
  if (!m) return null;
  const lo = Number(m[1]);
  const hi = Number(m[2]);
  return lo <= hi ? [lo, hi] : null;
}

/** Every bucket that overlaps one of the ranges asked for. */
function sizeBuckets(preset: string, ranges: string[], buckets: readonly (readonly [string, number, number])[]): string[] {
  const out = new Set<string>();
  for (const r of ranges) {
    const b = parseRange(r);
    if (!b) refuse(preset, `company size "${r}" is not a range like 11-50 or 10001+`);
    for (const [name, lo, hi] of buckets) if (lo <= b[1] && hi >= b[0]) out.add(name);
  }
  return [...out];
}

const INF = Number.POSITIVE_INFINITY;

// --- Preset 1: Leads Finder (code_crafter/leads-finder) ---------------------------------------

const LF = 'Leads Finder';
const LF_SENIORITY: Record<string, string> = {
  founder: 'founder',
  owner: 'owner',
  'c suite': 'c_suite',
  csuite: 'c_suite',
  cxo: 'c_suite',
  executive: 'c_suite',
  director: 'director',
  partner: 'partner',
  vp: 'vp',
  'vice president': 'vp',
  head: 'head',
  manager: 'manager',
  senior: 'senior',
  entry: 'entry',
  'entry level': 'entry',
  trainee: 'trainee',
  intern: 'trainee',
};
const LF_FUNCTION: Record<string, string> = {
  'c suite': 'c_suite',
  executive: 'c_suite',
  finance: 'finance',
  product: 'product_management',
  'product management': 'product_management',
  engineering: 'engineering',
  design: 'design',
  education: 'education',
  hr: 'human_resources',
  'human resources': 'human_resources',
  it: 'information_technology',
  'information technology': 'information_technology',
  legal: 'legal',
  marketing: 'marketing',
  operations: 'operations',
  sales: 'sales',
  support: 'support',
  'customer support': 'support',
};
const LF_SIZES = [
  ['1-10', 1, 10],
  ['11-20', 11, 20],
  ['21-50', 21, 50],
  ['51-100', 51, 100],
  ['101-200', 101, 200],
  ['201-500', 201, 500],
  ['501-1000', 501, 1000],
  ['1001-2000', 1001, 2000],
  ['2001-5000', 2001, 5000],
  ['5001-10000', 5001, 10000],
  ['10001-20000', 10001, 20000],
  ['20001-50000', 20001, 50000],
  ['50000+', 50001, INF],
] as const;

export const leadsFinder: PeoplePreset = apifyPreset({
  id: 'leads-finder',
  actorId: 'code_crafter/leads-finder',
  title: 'Leads Finder',
  description: 'People at companies, with work emails, from a large B2B contact database.',
  priceNote: 'About $2 per 1,000 people found, $0.50 at the least (Apify charges your Apify account). Approve it once at Apify first.',
  storeUrl: 'https://apify.com/code_crafter/leads-finder',
  mapInput(f) {
    const titles = clean(f.titles);
    const seniorities = clean(f.seniorities);
    const departments = clean(f.departments);
    const domains = clean(f.companyDomains);
    const industries = clean(f.industries);
    const sizes = clean(f.employeeRanges);
    const countries = clean(f.countries);
    return {
      fetch_count: limitOf(f),
      ...(titles.length ? { contact_job_title: titles } : {}),
      ...(seniorities.length ? { seniority_level: pick(LF, 'seniority', seniorities, LF_SENIORITY) } : {}),
      ...(departments.length ? { functional_level: pick(LF, 'department', departments, LF_FUNCTION) } : {}),
      ...(domains.length ? { company_domain: domains } : {}),
      ...(industries.length ? { company_industry: industryWords(LF, industries, LF_INDUSTRY) } : {}),
      ...(sizes.length ? { size: sizeBuckets(LF, sizes, LF_SIZES) } : {}),
      ...(countries.length ? { contact_location: countries.map((c) => countryName(LF, c, LEADS_FINDER_COUNTRIES).toLowerCase()) } : {}),
      ...(f.keywords?.trim() ? { company_keywords: [f.keywords.trim()] } : {}),
    };
  },
  mapOutput(raw) {
    return person({
      name: raw.full_name ?? [str(raw.first_name), str(raw.last_name)].filter(Boolean).join(' '),
      title: raw.job_title,
      company: raw.company_name,
      website: raw.company_domain ?? raw.company_website,
      linkedinUrl: raw.linkedin,
      country: raw.country,
    });
  },
  row: PeopleRow,
  limits: LIMITS,
});

// --- Preset 2: Leads Scraper (peakydev/leads-scraper-ppe) --------------------------------------

const LS = 'Leads Scraper';
const LS_SENIORITY: Record<string, string> = {
  owner: 'owner',
  founder: 'founder',
  'c suite': 'c_suite',
  csuite: 'c_suite',
  cxo: 'c_suite',
  executive: 'c_suite',
  partner: 'partner',
  vp: 'vp',
  'vice president': 'vp',
  head: 'head',
  director: 'director',
  manager: 'manager',
  senior: 'senior',
  entry: 'entry',
  'entry level': 'entry',
  intern: 'intern',
  trainee: 'intern',
};
const LS_DEPARTMENT: Record<string, string> = {
  executive: 'Executive',
  'c suite': 'Executive',
  technology: 'Technology',
  engineering: 'Technology',
  it: 'Technology',
  'information technology': 'Technology',
  sales: 'Sales - Marketing',
  marketing: 'Sales - Marketing',
  'sales marketing': 'Sales - Marketing',
  operations: 'Operations',
  'pro services': 'Pro Services',
  'professional services': 'Pro Services',
  finance: 'Finance',
  'medical science': 'Medical - Science',
  hr: 'Human Resources',
  'human resources': 'Human Resources',
  support: 'Customer Service',
  'customer service': 'Customer Service',
  'customer support': 'Customer Service',
  legal: 'Legal',
  'public relations': 'Public Relations',
  pr: 'Public Relations',
  'research and development': 'Research & Development',
  'research & development': 'Research & Development',
  'r&d': 'Research & Development',
  administration: 'Administration',
  'investor relations': 'Investor Relations',
  other: 'Other',
};
const LS_SIZES = [
  ['1 - 10', 1, 10],
  ['11 - 50', 11, 50],
  ['51 - 200', 51, 200],
  ['201 - 500', 201, 500],
  ['501 - 1000', 501, 1000],
  ['1001 - 5000', 1001, 5000],
  ['5001 - 10000', 5001, 10000],
  ['10001+', 10001, INF],
] as const;

export const leadsScraper: PeoplePreset = apifyPreset({
  id: 'leads-scraper',
  actorId: 'peakydev/leads-scraper-ppe',
  title: 'Leads Scraper',
  description: 'People with work emails and company details, searched by title, seniority, department and country.',
  priceNote: 'About $1.70 per 1,000 people found, at least 100 people per search (Apify charges your Apify account).',
  storeUrl: 'https://apify.com/peakydev/leads-scraper-ppe',
  mapInput(f) {
    const titles = clean(f.titles);
    const seniorities = clean(f.seniorities);
    const departments = clean(f.departments);
    const domains = clean(f.companyDomains);
    const industries = clean(f.industries);
    const sizes = clean(f.employeeRanges);
    const countries = clean(f.countries);
    return {
      // The Actor refuses a smaller number.
      totalResults: Math.max(APIFY_PRICE['leads-scraper']!.minPeople, limitOf(f)),
      // Always from the first page: the Actor otherwise resumes where an earlier run with the same filters stopped.
      startPage: 1,
      ...(titles.length ? { personTitle: titles } : {}),
      ...(seniorities.length ? { seniority: pick(LS, 'seniority', seniorities, LS_SENIORITY) } : {}),
      ...(departments.length ? { department: pick(LS, 'department', departments, LS_DEPARTMENT) } : {}),
      ...(domains.length ? { companyDomain: domains } : {}),
      ...(industries.length ? { industry: industryWords(LS, industries, LS_INDUSTRY) } : {}),
      ...(sizes.length ? { companyEmployeeSize: sizeBuckets(LS, sizes, LS_SIZES) } : {}),
      ...(countries.length ? { personCountry: countries.map((c) => countryName(LS, c, LEADS_SCRAPER_COUNTRIES)) } : {}),
      ...(f.keywords?.trim() ? { webKeywords: [f.keywords.trim()] } : {}),
    };
  },
  mapOutput(raw) {
    return person({
      name: [str(raw.firstName), str(raw.lastName)].filter(Boolean).join(' '),
      title: raw.title,
      company: raw.organizationName,
      website: raw.organizationWebsite ?? raw.organizationEmailDomain,
      linkedinUrl: raw.linkedinUrl,
      country: raw.country,
    });
  },
  row: PeopleRow,
  limits: LIMITS,
});

// --- Preset 3: LinkedIn profile search (harvestapi/linkedin-profile-search) --------------------

const LP = 'LinkedIn profile search';
/** LinkedIn seniority level ids (from the Actor's input schema). */
const LP_SENIORITY: Record<string, string> = {
  intern: '100',
  trainee: '100',
  'in training': '100',
  entry: '110',
  'entry level': '110',
  senior: '120',
  strategic: '130',
  manager: '210',
  head: '220',
  director: '220',
  vp: '300',
  'vice president': '300',
  'c suite': '310',
  csuite: '310',
  cxo: '310',
  executive: '310',
  owner: '320',
  partner: '320',
  founder: '320',
};
/** LinkedIn function ids (from the Actor's input schema). */
const LP_FUNCTION: Record<string, string> = {
  accounting: '1',
  administrative: '2',
  administration: '2',
  design: '3',
  'arts and design': '3',
  'business development': '4',
  consulting: '6',
  education: '7',
  engineering: '8',
  entrepreneurship: '9',
  finance: '10',
  healthcare: '11',
  'healthcare services': '11',
  hr: '12',
  'human resources': '12',
  it: '13',
  'information technology': '13',
  legal: '14',
  marketing: '15',
  media: '16',
  'media and communication': '16',
  operations: '18',
  product: '19',
  'product management': '19',
  'project management': '20',
  'program and project management': '20',
  purchasing: '21',
  'quality assurance': '22',
  'real estate': '23',
  research: '24',
  sales: '25',
  support: '26',
  'customer support': '26',
  'customer success': '26',
  'customer success and support': '26',
};
const LP_SIZES = [
  ['B', 1, 10],
  ['C', 11, 50],
  ['D', 51, 200],
  ['E', 201, 500],
  ['F', 501, 1000],
  ['G', 1001, 5000],
  ['H', 5001, 10000],
  ['I', 10001, INF],
] as const;
/** LinkedIn search pages hold 25 profiles. */
const LP_PAGE = 25;

const first = (v: unknown): Record<string, unknown> => rec(Array.isArray(v) ? v[0] : undefined);

export const linkedinProfiles: PeoplePreset = apifyPreset({
  id: 'linkedin-profiles',
  actorId: 'harvestapi/linkedin-profile-search',
  title: 'LinkedIn profile search',
  description: 'Public LinkedIn profiles by job title, seniority, department, company size and country. No LinkedIn login needed; no emails.',
  priceNote: 'About $8 per 1,000 profiles: $0.10 per page of 25 plus $0.004 per profile (Apify charges it to your Apify account).',
  storeUrl: 'https://apify.com/harvestapi/linkedin-profile-search',
  mapInput(f) {
    // Company websites and industry names cannot be searched here: the Actor takes LinkedIn
    // company URLs and LinkedIn industry ids only.
    if (clean(f.companyDomains).length) refuse(LP, 'cannot search by company website; remove it or pick another option');
    if (clean(f.industries).length) refuse(LP, 'cannot search by industry name; remove it or pick another option');
    const titles = clean(f.titles);
    const seniorities = clean(f.seniorities);
    const departments = clean(f.departments);
    const sizes = clean(f.employeeRanges);
    const countries = clean(f.countries);
    const limit = limitOf(f);
    return {
      // Full: the shape confirmed by the Actor's sample (current company, parsed country).
      profileScraperMode: 'Full',
      maxItems: limit,
      startPage: 1,
      // Required by the Actor's README to stop a narrow search from paging on to 100 pages.
      takePages: Math.max(1, Math.ceil(limit / LP_PAGE)),
      ...(titles.length ? { currentJobTitles: titles } : {}),
      ...(seniorities.length ? { seniorityLevelIds: pick(LP, 'seniority', seniorities, LP_SENIORITY) } : {}),
      ...(departments.length ? { functionIds: pick(LP, 'department', departments, LP_FUNCTION) } : {}),
      ...(sizes.length ? { companyHeadcount: sizeBuckets(LP, sizes, LP_SIZES) } : {}),
      ...(countries.length ? { locations: countries.map((c) => countryName(LP, c)) } : {}),
      ...(f.keywords?.trim() ? { searchQuery: f.keywords.trim() } : {}),
    };
  },
  mapOutput(raw) {
    const loc = rec(raw.location);
    return person({
      name: [str(raw.firstName), str(raw.lastName)].filter(Boolean).join(' '),
      title: first(raw.experience).position ?? raw.headline,
      company: first(raw.currentPosition).companyName ?? first(raw.experience).companyName,
      linkedinUrl: raw.linkedinUrl,
      country: rec(loc.parsed).countryCode ?? loc.countryCode,
    });
  },
  row: PeopleRow,
  limits: LIMITS,
});

/** Every preset, in the order the settings list them. */
export const APIFY_PRESETS: readonly PeoplePreset[] = [leadsFinder, leadsScraper, linkedinProfiles];
/**
 * Leads Scraper: it needs no approval at Apify. Leads Finder asks for full access to the Apify account, and
 * Apify refuses such an Actor (HTTP 403) until the account holder has approved it once in the Apify Console.
 */
export const DEFAULT_APIFY_PRESET = DEFAULT_APIFY_PRESET_ID;

/** What the settings screen shows per preset (no mapper code). */
export function apifyPresetChoices(): { id: string; title: string; description: string; priceNote: string; storeUrl: string }[] {
  return APIFY_PRESETS.map(({ id, title, description, priceNote, storeUrl }) => ({ id, title, description, priceNote, storeUrl }));
}
