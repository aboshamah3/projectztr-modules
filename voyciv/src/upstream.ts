// Where the VoyCiv API lives: the one place the address is written for the code. `tool.json` repeats
// it as the provider's `egress` (a manifest cannot import a constant); the build refuses a mismatch.
// A build can use another address with `ZTR_VOYCIV_UPSTREAM_HOST` (`scripts/inject-host.mjs`, run by
// `pnpm build`): it is then replaced in the built bundle and the built manifest, never here.
export const UPSTREAM_HOST: string = 'app.voyciv.com';
