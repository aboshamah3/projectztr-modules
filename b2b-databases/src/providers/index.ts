// Provider registry of the tool: the ids, their egress hosts and implementations.
import type { PeopleSearchFilters, ProviderImpl } from '@ztr/sdk';
import { createApifyProvider, APIFY_ID, countBilling as apifyCountBilling } from './apify.js';
import { createApolloProvider, APOLLO_ID, countBilling as apolloCountBilling } from './apollo.js';
import { createHunterProvider, HUNTER_ID, countBilling as hunterCountBilling } from './hunter.js';
import { createLeadoceanProvider, LEADOCEAN_ID, countBilling as leadoceanCountBilling } from './leadocean.js';
import { createPdlProvider, PDL_ID, countBilling as pdlCountBilling } from './people-data-labs.js';
import { COMPANIES_HOUSE_ID, GLEIF_ID, createCompaniesHouseProvider, createGleifProvider, countBilling as registersCountBilling } from './registers.js';
import { createProspeoProvider, PROSPEO_ID, countBilling as prospeoCountBilling } from './prospeo.js';
import { createIcypeasProvider, ICYPEAS_ID, countBilling as icypeasCountBilling } from './icypeas.js';
import { createRocketreachProvider, ROCKETREACH_ID, countBilling as rocketreachCountBilling, countAvailable as rocketreachCountAvailable } from './rocketreach.js';
import { createLushaProvider, LUSHA_ID, countBilling as lushaCountBilling, countAvailable as lushaCountAvailable } from './lusha.js';

export const RECOMMENDED_PROVIDER = LEADOCEAN_ID;
/** Providers that answer people searches (the others are company registers). */
export const SEARCH_PROVIDER_IDS = [LEADOCEAN_ID, PDL_ID, APOLLO_ID, HUNTER_ID, APIFY_ID, PROSPEO_ID, ICYPEAS_ID, ROCKETREACH_ID, LUSHA_ID] as const;
export const REGISTER_PROVIDER_IDS = [COMPANIES_HOUSE_ID, GLEIF_ID] as const;
/**
 * Whether `count` is the vendor's real total. Apify can only give an upper bound; RocketReach cannot
 * count at all; Lusha's total is exact only when it says so (`totalGuaranteed`).
 */
export const COUNT_EXACT: Record<string, boolean> = {
  [LEADOCEAN_ID]: true,
  [PDL_ID]: true,
  [APOLLO_ID]: true,
  [HUNTER_ID]: true,
  [APIFY_ID]: false,
  [PROSPEO_ID]: true,
  [ICYPEAS_ID]: true,
  [ROCKETREACH_ID]: false,
  [LUSHA_ID]: false,
};
/**
 * Whether the vendor can size an audience before a search. When it cannot (Apify, RocketReach),
 * `b2b_databases.count` stores the most a fetch may take instead, marked as not exact.
 */
export const COUNT_AVAILABLE: Record<string, boolean> = {
  [APIFY_ID]: false,
  [ROCKETREACH_ID]: rocketreachCountAvailable,
  [LUSHA_ID]: lushaCountAvailable,
};

/** `free`: counting costs nothing; `metered`: a count uses a record. Each provider file declares its own. */
export type CountBilling = 'free' | 'metered';
export const COUNT_BILLING: Record<string, CountBilling> = {
  [LEADOCEAN_ID]: leadoceanCountBilling,
  [PDL_ID]: pdlCountBilling,
  [APOLLO_ID]: apolloCountBilling,
  [HUNTER_ID]: hunterCountBilling,
  [APIFY_ID]: apifyCountBilling,
  [PROSPEO_ID]: prospeoCountBilling,
  [ICYPEAS_ID]: icypeasCountBilling,
  [ROCKETREACH_ID]: rocketreachCountBilling,
  [LUSHA_ID]: lushaCountBilling,
  [COMPANIES_HOUSE_ID]: registersCountBilling,
  [GLEIF_ID]: registersCountBilling,
};

export function createProviders(): Record<string, ProviderImpl> {
  return {
    [LEADOCEAN_ID]: createLeadoceanProvider(),
    [PDL_ID]: createPdlProvider(),
    [APOLLO_ID]: createApolloProvider(),
    [HUNTER_ID]: createHunterProvider(),
    [APIFY_ID]: createApifyProvider(),
    // Prospeo: its own factory (it maps Prospeo's HTTP 400 error codes), not makeProvider(prospeoBackend).
    [PROSPEO_ID]: createProspeoProvider(),
    [ICYPEAS_ID]: createIcypeasProvider(),
    [ROCKETREACH_ID]: createRocketreachProvider(),
    [LUSHA_ID]: createLushaProvider(),
    [COMPANIES_HOUSE_ID]: createCompaniesHouseProvider(),
    [GLEIF_ID]: createGleifProvider(),
  };
}

export type Filters = PeopleSearchFilters;
export { LEADOCEAN_ID, PDL_ID, APOLLO_ID, HUNTER_ID, APIFY_ID, PROSPEO_ID, ICYPEAS_ID, ROCKETREACH_ID, LUSHA_ID, COMPANIES_HOUSE_ID, GLEIF_ID };
export { APIFY_PRESETS, DEFAULT_APIFY_PRESET, apifyPresetChoices } from './apify-presets.js';
