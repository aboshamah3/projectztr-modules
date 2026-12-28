import type { ProviderImpl } from '@ztr/sdk';
import { createApifyProvider } from './apify.js';
import { createBraveProvider } from './brave-search.js';
import { createExaProvider } from './exa.js';

export { EXA_ID as PROVIDER_ID, exaSearch } from './exa.js';
export { braveSearch } from './brave-search.js';
export { APIFY_ACTOR, APIFY_MAX_CHARGE_USD, apifySearch, runApifySearch } from './apify.js';
export { BILLING, PRICE_MICROS } from './common.js';

export function createProviders(): Record<string, ProviderImpl> {
  return { exa: createExaProvider(), 'brave-search': createBraveProvider(), apify: createApifyProvider() };
}
