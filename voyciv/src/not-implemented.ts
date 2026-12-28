// Scaffold marker: the whole surface is declared first and each file filled in. A stub fails with
// `unavailable` and details `{ reason: 'not_implemented' }` (there is no `not_implemented` code).
import { ZtrError } from '@ztr/sdk';

export function notImplemented(what: string): never {
  throw new ZtrError('unavailable', `${what} is not implemented yet`, { reason: 'not_implemented' });
}

export function isNotImplemented(err: unknown): boolean {
  return err instanceof ZtrError && (err.details as { reason?: unknown } | undefined)?.reason === 'not_implemented';
}
