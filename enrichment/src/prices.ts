// What one call can cost at each provider, in one place beside how it is paid. The same figures stand in
// tool.json (`pricing`), where core reads the most a call may cost; a test keeps the two equal.
// Read on the vendors' price pages on 2026-12-25. Every one of them sells credits with a plan, so nothing
// here is money that leaves an account per lookup.

/** How a provider is paid: with money per call, with credits of a plan the person already has, or not at all. */
export type Billing = 'money' | 'credits' | 'none';

interface CreditPrice {
  /** One credit on the dearest normal plan, in micro-USD. */
  creditMicros: number;
  /** The most credits one lookup takes. */
  maxCredits: number;
}

export const CREDIT_PRICE: Readonly<Record<string, CreditPrice>> = {
  // Basic, $19 for 1,000 credits; 1 per address found.
  icypeas: { creditMicros: 19_000, maxCredits: 1 },
  // Starter, 49 euros for 2,000 credits; 1 per address found.
  hunter: { creditMicros: 30_000, maxCredits: 1 },
  // Starter, $49; Prospeo's own pages name 1,000 and 2,000 credits, so the smaller number counts. A phone
  // number would be 10 credits: it is not asked for.
  prospeo: { creditMicros: 49_000, maxCredits: 1 },
  // Basic, $49.99 for 2,000 credits; 1 per work address, 2 per personal one.
  leadmagic: { creditMicros: 25_000, maxCredits: 2 },
  // $99 for 5,000 credits; 1 per address found.
  findymail: { creditMicros: 20_000, maxCredits: 1 },
  // Pro, $29 for 500 credits; 1 per work address. A phone number would be 10 credits: it is not asked for.
  fullenrich: { creditMicros: 58_000, maxCredits: 1 },
  // Pro, $98 for 350 credits; 1 per person matched.
  'people-data-labs': { creditMicros: 280_000, maxCredits: 1 },
};

/** How each provider is paid; `pricing.billing` in tool.json says the same. */
export const BILLING: Readonly<Record<string, Billing>> = Object.fromEntries(Object.keys(CREDIT_PRICE).map((id) => [id, 'credits' as const]));

const maxOf = (p: CreditPrice): number => p.creditMicros * p.maxCredits;
const DEAREST_LOOKUP = Math.max(...Object.values(CREDIT_PRICE).map(maxOf));

/** The most one lookup can cost; a provider this version does not know counts as the dearest one. */
export const lookupMaxMicros = (providerId: string): number => {
  const p = CREDIT_PRICE[providerId];
  return p ? maxOf(p) : DEAREST_LOOKUP;
};

/** The credits a vendor used, in micro-USD. */
export const creditsMicros = (providerId: string, credits: number): number => Math.ceil(Math.max(0, credits) * (CREDIT_PRICE[providerId]?.creditMicros ?? DEAREST_LOOKUP));

/** One email check, by provider of the verification tool (`tools/verification/tool.json`; a test keeps the two equal). */
export const CHECK_PRICE: Readonly<Record<string, CostPart>> = {
  builtin: { maxMicros: 0, billing: 'none' },
  millionverifier: { maxMicros: 3_900, billing: 'credits' },
  hunter: { maxMicros: 15_000, billing: 'credits' },
};
const DEAREST_CHECK = Object.values(CHECK_PRICE).reduce((a, b) => (b.maxMicros > a.maxMicros ? b : a));

export interface CostPart {
  maxMicros: number;
  billing: Billing;
}

export const lookupPart = (providerId: string): CostPart => ({ maxMicros: lookupMaxMicros(providerId), billing: BILLING[providerId] ?? 'credits' });

/** The most a check can cost when it is not known which verifier is asked. */
export const CHECK_MAX_MICROS = DEAREST_CHECK.maxMicros;

/** A check by whichever connected verifier is asked: the dearest one counts. Nothing when none is connected. */
export const checkPart = (verifiers: readonly string[]): CostPart =>
  verifiers.map((id) => CHECK_PRICE[id] ?? DEAREST_CHECK).reduce<CostPart>((a, b) => (b.maxMicros > a.maxMicros ? b : a), { maxMicros: 0, billing: 'none' });

/** One page read, by provider of the scraping tool (`tools/scraping/tool.json`; a test keeps the two equal). */
export const PAGE_PRICE: Readonly<Record<string, CostPart>> = {
  builtin: { maxMicros: 0, billing: 'none' },
  firecrawl: { maxMicros: 22_000, billing: 'credits' },
  apify: { maxMicros: 50_000, billing: 'money' },
};
const DEAREST_PAGE = Object.values(PAGE_PRICE).reduce((a, b) => (b.maxMicros > a.maxMicros ? b : a));

/** One page by whichever connected reader is asked: the dearest one counts. Nothing when none is connected. */
export const pagePart = (scrapers: readonly string[]): CostPart =>
  scrapers.map((id) => PAGE_PRICE[id] ?? DEAREST_PAGE).reduce<CostPart>((a, b) => (b.maxMicros > a.maxMicros ? b : a), { maxMicros: 0, billing: 'none' });

export interface Cost {
  maxMicros: number;
  /** The part that is paid with money; left out when all of it is. */
  moneyMicros?: number;
}

/** The cost of a mix of providers, for `people` people: all of it, and the part that is money. */
export function sumCost(parts: readonly CostPart[], people = 1): Cost {
  const total = (ps: readonly CostPart[]) => people * ps.reduce((n, p) => n + p.maxMicros, 0);
  return withMoney(total(parts), total(parts.filter((p) => p.billing === 'money')));
}

const withMoney = (maxMicros: number, moneyMicros: number): Cost => (maxMicros > 0 && moneyMicros >= maxMicros ? { maxMicros } : { maxMicros, moneyMicros });

export function addCost(a: Cost, b: Cost): Cost {
  return withMoney(a.maxMicros + b.maxMicros, (a.moneyMicros ?? a.maxMicros) + (b.moneyMicros ?? b.maxMicros));
}

/** The cost of a run that stops at `limitMicros`: what it spends may all be the money part. */
export function atMost(c: Cost, limitMicros: number): Cost {
  const maxMicros = Math.min(c.maxMicros, limitMicros);
  return withMoney(maxMicros, Math.min(c.moneyMicros ?? c.maxMicros, maxMicros));
}

/**
 * The paid lookups one person can take, at their dearest. The chosen provider is asked first; when it is
 * down, throttled or empty, core asks the next connected one instead, so the dearest of those counts. The
 * alternatives follow, without one that already answered.
 */
export function worstLookups(chosen: string, connected: readonly string[], alternatives: readonly string[]): string[] {
  const price = (ids: string[]) => ids.reduce((n, id) => n + lookupMaxMicros(id), 0);
  return (connected.length > 0 ? [...connected] : [chosen])
    .map((first) => [first, ...new Set(alternatives.filter((a) => a !== first && a !== chosen))])
    .reduce((a, b) => (price(b) > price(a) ? b : a));
}
