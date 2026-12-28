// The one vendor call that puts prospects into a sequencer campaign. It lives with the provider
// code (release boundary: outside core's sequence/delegate.ts, only tool provider code calls
// `.addProspects(`); ../shared.ts drives it once per chunk from `addOnce`, after the approved
// launch handed the recipients over.
import type { ProviderCtx, SequenceProspect } from '@ztr/sdk';
import type { VendorAdapter } from '../shared.js';

export function vendorAddProspects(
  a: VendorAdapter,
  ctx: ProviderCtx,
  campaignId: string,
  people: SequenceProspect[],
): ReturnType<VendorAdapter['addProspects']> {
  return a.addProspects(ctx, campaignId, people);
}
