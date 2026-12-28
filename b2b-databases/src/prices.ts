// What each connection of this tool costs: the one place the prices live. `tool.json` states the same
// figures (a test compares them), core holds them before a call, and the search page shows them.
// Every price was read on the vendor's own pages on 2026-12-25. Where a plan sells credits, one credit
// is counted at the dearest normal plan, so the figure is the most a call can cost, never a guess below it.

/** How a connection is paid: in money per call, out of the credits of a plan, or not at all. */
export type Billing = 'money' | 'credits' | 'none';
export const BILLING: Readonly<Record<string, Billing>> = {
  leadocean: 'credits',
  apollo: 'none',
  'people-data-labs': 'credits',
  apify: 'money',
  prospeo: 'credits',
  icypeas: 'credits',
  lusha: 'credits',
  rocketreach: 'none',
  hunter: 'credits',
  'companies-house': 'none',
  gleif: 'none',
};
const NAME: Readonly<Record<string, string>> = {
  leadocean: 'LeadOcean',
  apollo: 'Apollo',
  'people-data-labs': 'People Data Labs',
  prospeo: 'Prospeo',
  icypeas: 'Icypeas',
  lusha: 'Lusha',
  rocketreach: 'RocketReach',
  hunter: 'Hunter',
};

/** People asked for per call: the largest page a search fetches. */
export const PAGE_PEOPLE = 100;
/** The assumed price per record at a provider this tool has no price for (another tool's). */
export const DEFAULT_COST_PER_RECORD_USD = 0.05;

interface CreditPrice {
  /** One credit in micro-dollars. */
  creditMicros: number;
  /** People one credit pays for. */
  people: number;
  /** A started credit counts as a whole one. */
  whole: boolean;
  /** People a count is charged for (0: counting is free). */
  countPeople: number;
  /** What the vendor calls its unit. */
  unit: 'credit' | 'record';
}
export const CREDIT_PRICE: Readonly<Record<string, CreditPrice>> = {
  // Solo: $97 a month, 150,000 records a week: 600,000 in four weeks, $0.00016 each, rounded up.
  leadocean: { creditMicros: 200, people: 1, whole: true, countPeople: 0, unit: 'record' },
  // Pro: $98 for 350 credits; one credit per person returned, a count returns one.
  'people-data-labs': { creditMicros: 280_000, people: 1, whole: true, countPeople: 1, unit: 'credit' },
  // Starter: $49 for 1,000 credits; one credit per page of up to 25 people, a count is one page.
  prospeo: { creditMicros: 49_000, people: 25, whole: true, countPeople: 1, unit: 'credit' },
  // Basic: $19 for 1,000 credits; 0.02 credit per person, counting is free.
  icypeas: { creditMicros: 19_000, people: 50, whole: false, countPeople: 0, unit: 'credit' },
  // $49.90 for 400 credits; at most one credit per person returned, a count is the smallest page.
  lusha: { creditMicros: 124_750, people: 1, whole: true, countPeople: 10, unit: 'credit' },
  // Starter: EUR 49 for 2,000 credits, about $0.03 each; one credit per 10 addresses, counting is free.
  hunter: { creditMicros: 30_000, people: 10, whole: true, countPeople: 0, unit: 'credit' },
};

/** The most one Apify search may be charged: held at the start and sent to Apify as its limit. */
export const APIFY_START_MAX_USD = 25;
interface ApifyPrice {
  startMicros: number;
  personMicros: number;
  /** Charged per page of `pagePeople` people, for a search that charges pages. */
  pageMicros?: number;
  pagePeople?: number;
  /** The fewest people the search takes. */
  minPeople: number;
  /** The smallest limit Apify accepts for it. */
  minimumMicros: number;
}
/** Apify's prices per named search (the dearest plan's), by preset id. */
export const APIFY_PRICE: Readonly<Record<string, ApifyPrice>> = {
  'leads-finder': { startMicros: 20_000, personMicros: 2_000, minPeople: 1, minimumMicros: 500_000 },
  'leads-scraper': { startMicros: 5_000, personMicros: 1_700, minPeople: 100, minimumMicros: 0 },
  'linkedin-profiles': { startMicros: 0, personMicros: 4_000, pageMicros: 100_000, pagePeople: 25, minPeople: 1, minimumMicros: 100_000 },
};

/** The two settings a price depends on. */
export interface PriceSettings {
  /** What one record costs on the person's own plan; null: the vendor's price above. */
  estimatedCostPerRecordUsd: number | null;
  apifyPreset: string;
}
/** The most something may cost, in the shape of an action's cost estimate. */
export interface Price {
  maxMicros: number;
  /** 0 when nothing of it is paid in money (credits of a plan, or free); left out when all of it is. */
  moneyMicros?: number;
  basis: string;
}

/** Lusha's page limits. */
export const LUSHA_MIN_PAGE = 10;
/**
 * The smallest page size Lusha allows whose one page holds rows `offset` .. `offset + limit - 1`, so a
 * wanted slice never straddles two pages; the plain clamp when none does.
 */
export function pageSizeFor(offset: number, limit: number): number {
  const first = Math.max(LUSHA_MIN_PAGE, Math.min(limit, PAGE_PEOPLE));
  for (let s = first; s <= PAGE_PEOPLE; s++) {
    if (Math.floor(offset / s) === Math.floor((offset + Math.max(1, limit) - 1) / s)) return s;
  }
  return first;
}
/** The people Lusha charges for when `people` are fetched in pages of 100: whole pages of at least 10. */
export function lushaBilled(people: number): number {
  let billed = 0;
  for (let offset = 0; offset < people; offset += PAGE_PEOPLE) billed += pageSizeFor(offset, Math.min(PAGE_PEOPLE, people - offset));
  return billed;
}

const micros = (usd: number): number => Math.round(usd * 1_000_000);
const count = (n: number): string => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
/** `$0.10`; a smaller amount than a cent is said in words, never as `$0.00`. */
export const usdText = (m: number): string => (m > 0 && m < 10_000 ? 'less than $0.01' : `$${(m / 1_000_000).toFixed(2)}`);

function creditsFor(id: string, p: CreditPrice, people: number): number {
  const billed = id === 'lusha' ? lushaBilled(people) : people;
  // 12 digits: 100 people at 0.02 credit are 2 credits, not 2.0000000000000004.
  return p.whole ? Math.ceil(billed / p.people) : Number((billed / p.people).toPrecision(12));
}

function apifyMicros(preset: string, people: number): number {
  const p = APIFY_PRICE[preset];
  if (!p) return micros(APIFY_START_MAX_USD);
  const n = Math.max(people, p.minPeople);
  const sum = p.startMicros + n * p.personMicros + (p.pageMicros && p.pagePeople ? Math.ceil(n / p.pagePeople) * p.pageMicros : 0);
  return Math.min(micros(APIFY_START_MAX_USD), Math.max(p.minimumMicros, sum));
}

/** The most a fetch of `people` people may cost at a provider (null: unknown), and how that was worked out. */
export function fetchPrice(providerId: string | null, people: number, s: PriceSettings): Price {
  const id = providerId ?? '';
  const billing = BILLING[id];
  const upTo = `up to ${count(people)}`;
  if (billing === 'none') return { maxMicros: 0, moneyMicros: 0, basis: `${upTo} people: searching costs nothing${NAME[id] ? ` at ${NAME[id]}` : ''}` };
  const own = s.estimatedCostPerRecordUsd;
  if (own !== null || billing === undefined) {
    const usd = own ?? DEFAULT_COST_PER_RECORD_USD;
    return { maxMicros: people * micros(usd), ...(billing === 'credits' ? { moneyMicros: 0 } : {}), basis: `${upTo} records at $${usd}` };
  }
  if (people <= 0) return { maxMicros: 0, ...(billing === 'credits' ? { moneyMicros: 0 } : {}), basis: `${upTo} people` };
  if (billing === 'money') {
    const max = apifyMicros(s.apifyPreset, people);
    return { maxMicros: max, basis: `${upTo} people with the Apify search "${s.apifyPreset}", at most ${usdText(max)}` };
  }
  const p = CREDIT_PRICE[id]!;
  const credits = creditsFor(id, p, people);
  const max = Math.ceil(credits * p.creditMicros);
  const cost = usdText(max);
  return {
    maxMicros: max,
    moneyMicros: 0,
    basis: `${upTo} people: ${count(credits)} ${NAME[id]} ${p.unit}${credits === 1 ? '' : 's'}, ${cost.startsWith('$') ? `about ${cost}` : cost}`,
  };
}

/** The most one count may cost at a provider. An unknown provider is taken to charge one record. */
export function countPrice(providerId: string | null, s: PriceSettings): Price {
  const id = providerId ?? '';
  const p = CREDIT_PRICE[id];
  const people = p ? p.countPeople : BILLING[id] === undefined ? 1 : 0;
  if (people === 0) return { maxMicros: 0, moneyMicros: 0, basis: 'counting is free' };
  const price = fetchPrice(providerId, people, s);
  const own = s.estimatedCostPerRecordUsd ?? (p ? null : DEFAULT_COST_PER_RECORD_USD);
  return { ...price, basis: own !== null ? `one count at $${own} a record` : `one count: ${price.basis.replace(/^[^:]*: /, '')}` };
}

/** The most people, up to `most`, whose fetch costs no more than `maxMicros`. */
export function affordablePeople(providerId: string | null, most: number, maxMicros: number, s: PriceSettings): number {
  let lo = 0;
  let hi = Math.max(0, most);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fetchPrice(providerId, mid, s).maxMicros <= maxMicros) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * What a finished call cost: the credits the vendor says it took, else the price of the people it
 * returned. A price per record set by the person counts instead (their plan may be cheaper).
 */
export function usedMicros(providerId: string, records: number, credits: number | undefined, s: PriceSettings): number {
  if (credits === 0 || records <= 0) return 0;
  const p = CREDIT_PRICE[providerId];
  if (credits !== undefined && p && s.estimatedCostPerRecordUsd === null) return Math.ceil(credits * p.creditMicros);
  return fetchPrice(providerId, records, s).maxMicros;
}
