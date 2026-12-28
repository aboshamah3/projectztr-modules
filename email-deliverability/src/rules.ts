// The cap rule: a bounce rate over 5% or a complaint rate over 0.3% in the trailing
// 7 days halves the mailbox's daily cap. Rates need a minimum sample so one bounce out of three
// sends does not throttle a new mailbox.
export const BOUNCE_LIMIT = 0.05;
export const COMPLAINT_LIMIT = 0.003;
export const WINDOW_DAYS = 7;
export const DEFAULT_MIN_SENDS = 20;

export interface DayCounts {
  sent: number;
  bounced: number;
  complained: number;
}
export type Breach = 'bounce' | 'complaint' | 'both';
export interface Assessment extends DayCounts {
  bounceRate: number;
  complaintRate: number;
  enoughData: boolean;
  breach: Breach | null;
}

export function assess(days: DayCounts[], minSends: number): Assessment {
  const t = days.reduce(
    (a, d) => ({ sent: a.sent + d.sent, bounced: a.bounced + d.bounced, complained: a.complained + d.complained }),
    { sent: 0, bounced: 0, complained: 0 },
  );
  const bounceRate = t.sent > 0 ? t.bounced / t.sent : 0;
  const complaintRate = t.sent > 0 ? t.complained / t.sent : 0;
  const enoughData = t.sent >= minSends;
  const b = enoughData && bounceRate > BOUNCE_LIMIT;
  const c = enoughData && complaintRate > COMPLAINT_LIMIT;
  return { ...t, bounceRate, complaintRate, enoughData, breach: b && c ? 'both' : b ? 'bounce' : c ? 'complaint' : null };
}

/** Half the cap, rounded down, never below 1. */
export const halve = (cap: number): number => Math.max(1, Math.floor(cap / 2));

/** First day (UTC, `YYYY-MM-DD`) of the trailing window ending on `now`'s day. */
export function windowStart(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (WINDOW_DAYS - 1)));
  return d.toISOString().slice(0, 10);
}
