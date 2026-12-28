// Every provider of the enrichment tool, keyed by its manifest id, with its egress hosts.
import type { ProviderImpl } from '@ztr/sdk';
import type { ProviderSpec } from '../common.js';
import { icypeasSpec } from './icypeas.js';
import { hunterSpec } from './hunter.js';
import { prospeoSpec } from './prospeo.js';
import { leadMagicSpec } from './leadmagic.js';
import { findymailSpec } from './findymail.js';
import { fullEnrichSpec } from './fullenrich.js';
import { pdlSpec } from './people-data-labs.js';
import { makeProvider } from '../common.js';

export const RECOMMENDED_PROVIDER = 'icypeas';

/** Waterfall order of the alternatives (after the tool's chosen provider). */
export const SPECS: readonly ProviderSpec[] = [icypeasSpec, hunterSpec, prospeoSpec, leadMagicSpec, findymailSpec, fullEnrichSpec, pdlSpec];

export const PROVIDER_IDS = SPECS.map((s) => s.id);

/** The host each provider may reach (same as tool.json `egress`). */
export function egressOf(spec: ProviderSpec): string[] {
  return [new URL(spec.base).host];
}

export function specOf(id: string): ProviderSpec | undefined {
  return SPECS.find((s) => s.id === id);
}

export function createProviders(): Record<string, ProviderImpl> {
  return Object.fromEntries(SPECS.map((s) => [s.id, makeProvider(s)]));
}
