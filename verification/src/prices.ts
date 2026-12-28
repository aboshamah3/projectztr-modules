// What one email check can cost at each provider, in one place beside how it is paid. The same figures stand
// in tool.json (`pricing`), where core reads the most a call may cost; a test keeps the two equal. The
// enrichment tool counts with them too (`tools/enrichment/src/prices.ts`). Read on the vendors' price pages
// on 2026-12-25.

/** How a provider is paid: with money per call, with credits the person already has, or not at all. */
export type Billing = 'money' | 'credits' | 'none';

export const CHECK_PRICE: Readonly<Record<string, { maxMicros: number; billing: Billing }>> = {
  builtin: { maxMicros: 0, billing: 'none' },
  // $39 for 10,000 credits; 1 per check.
  millionverifier: { maxMicros: 3_900, billing: 'credits' },
  // Starter, 49 euros for 2,000 credits (about $0.03 each); half a credit per check.
  hunter: { maxMicros: 15_000, billing: 'credits' },
};

const DEAREST = Object.values(CHECK_PRICE).reduce((a, b) => (b.maxMicros > a.maxMicros ? b : a));

/** The price of a check by whichever of these connections core asks: the dearest one counts, also when none is known. */
export const checkPrice = (providerIds: readonly string[]): { maxMicros: number; billing: Billing } =>
  providerIds.length === 0 ? DEAREST : providerIds.map((id) => CHECK_PRICE[id] ?? DEAREST).reduce((a, b) => (b.maxMicros > a.maxMicros ? b : a));

export const checkMaxMicros = (providerIds: readonly string[]): number => checkPrice(providerIds).maxMicros;

export const usd = (micros: number): string => `$${Number((micros / 1_000_000).toFixed(4))}`;

/** For an approval: `n` checks at most, and the part of the cost that is money. */
export function checksEstimate(n: number, providerIds: readonly string[], upTo: boolean): { maxMicros: number; moneyMicros?: number; currency: 'USD'; basis: string } {
  const { maxMicros: each, billing } = checkPrice(providerIds);
  const some = `${upTo ? 'up to ' : ''}${n}`;
  if (each === 0) return { maxMicros: 0, moneyMicros: 0, currency: 'USD', basis: `${some} free built-in check${n === 1 ? '' : 's'}` };
  const basis = `${some} check${n === 1 ? '' : 's'}${upTo ? ` at up to ${usd(each)} each` : ''}`;
  if (billing === 'money') return { maxMicros: n * each, currency: 'USD', basis };
  return { maxMicros: n * each, moneyMicros: 0, currency: 'USD', basis: `${basis} (in credits of your own plans)` };
}
