// Reading a provider's answers: they are data from outside, so every field is checked before it is used.
import { ZtrError } from '@ztr/sdk';

export type Row = Record<string, unknown>;
export const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v);
export const rowsOf = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isRow) : []);
export const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
/** An id of the provider: shown to people and assistants, so nothing but an id passes. */
export const idOf = (v: unknown): string | null => {
  const s = str(v);
  return s !== null && /^[\w.:-]{1,200}$/.test(s) ? s : null;
};
export const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
/** ISO 8601, or null: InboxKit writes 1970 where it means "no date". */
export function isoDate(v: unknown): string | null {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(t) || t < Date.UTC(2000, 0, 1) ? null : new Date(t).toISOString();
}
export const unexpected = (name: string): ZtrError => new ZtrError('unavailable', `${name} returned an unexpected response`);

/** Reads have to be quick: the order waits for them. */
export const READ_TIMEOUT_MS = 15_000;
export const MAX_PAGES = 20;

export const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1);
export const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
