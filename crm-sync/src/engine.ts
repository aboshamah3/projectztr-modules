// The two-way sync rules, as pure functions over one linked record:
// - Conflict: when both sides changed a field since they last agreed (the assertion's synced
//   value), the side that asserted it later wins; a tie keeps the local value.
// - Suppression: a local suppression is never overwritten by the CRM. A CRM opt-out suppresses
//   locally; a CRM "not opted out" never lifts a local suppression, and push never sends "false".
// - Deletion: a CRM delete only marks the link (the caller never deletes the local person).
import { sameValue, truthy, type FieldMapping, type LocalField } from './common.js';

export interface Assertion {
  field: LocalField;
  /** The last value both sides agreed on. */
  syncedValue: unknown;
  localAt: Date | null;
  remoteAt: Date | null;
}

export interface LocalSnapshot {
  values: Partial<Record<LocalField, unknown>>;
  /** When each local value was asserted (provenance), when known. */
  at: Partial<Record<LocalField, Date>>;
  suppressed: boolean;
}

export type PullDecision =
  /** Write the CRM value locally. */
  | { field: LocalField; kind: 'apply'; value: unknown; conflict: boolean }
  /** Both changed and the local assertion is newer (or the same age): keep local. */
  | { field: LocalField; kind: 'keep_local'; value: unknown; conflict: true }
  /** The CRM value is older than one already seen: ignore it. */
  | { field: LocalField; kind: 'stale'; value: unknown; conflict: false }
  /** Both sides already hold the value. */
  | { field: LocalField; kind: 'same'; value: unknown; conflict: false }
  /** The CRM opted the contact out: add a local suppression. */
  | { field: 'suppressed'; kind: 'suppress'; value: true; conflict: false }
  /** The contact is suppressed here: the CRM value does not change that. */
  | { field: 'suppressed'; kind: 'keep_suppression'; value: unknown; conflict: false };

const pulls = (m: FieldMapping) => m.direction === 'both' || m.direction === 'pull';
const pushes = (m: FieldMapping) => m.direction === 'both' || m.direction === 'push';
const blank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

/**
 * What to do with each mapped field of one CRM change. `local` is null when the CRM record matches
 * no local person yet (everything is applied to the new person).
 */
export function decidePull(
  mappings: FieldMapping[],
  remoteFields: Record<string, unknown>,
  remoteAt: Date,
  local: LocalSnapshot | null,
  assertions: Map<LocalField, Assertion>,
): PullDecision[] {
  const out: PullDecision[] = [];
  for (const m of mappings) {
    if (!pulls(m) || !Object.hasOwn(remoteFields, m.remoteField)) continue;
    const rv = remoteFields[m.remoteField];
    const f = m.localField;
    if (f === 'suppressed') {
      const optedOut = truthy(rv);
      if (local?.suppressed) out.push(optedOut ? { field: f, kind: 'same', value: true, conflict: false } : { field: f, kind: 'keep_suppression', value: rv, conflict: false });
      else if (optedOut) out.push({ field: f, kind: 'suppress', value: true, conflict: false });
      else out.push({ field: f, kind: 'same', value: false, conflict: false });
      continue;
    }
    if (blank(rv) && f === 'email') continue; // a CRM record never blanks the address it is matched by
    if (!local) {
      if (!blank(rv)) out.push({ field: f, kind: 'apply', value: rv, conflict: false });
      continue;
    }
    const lv = local.values[f];
    const a = assertions.get(f);
    if (sameValue(rv, lv)) {
      out.push({ field: f, kind: 'same', value: rv, conflict: false });
      continue;
    }
    if (a?.remoteAt && remoteAt.getTime() < a.remoteAt.getTime()) {
      out.push({ field: f, kind: 'stale', value: rv, conflict: false });
      continue;
    }
    const localChanged = a ? !sameValue(lv, a.syncedValue) : !blank(lv);
    if (!localChanged) {
      out.push({ field: f, kind: 'apply', value: rv, conflict: false });
      continue;
    }
    const la = local.at[f] ?? a?.localAt ?? null;
    if (la === null || remoteAt.getTime() > la.getTime()) out.push({ field: f, kind: 'apply', value: rv, conflict: true });
    else out.push({ field: f, kind: 'keep_local', value: lv, conflict: true });
  }
  return out;
}

export interface PushPlan {
  /** CRM property -> value, for the change sent to the provider. */
  fields: Record<string, unknown>;
  /** The assertions to record once the CRM accepted the change. */
  agreed: { field: LocalField; value: unknown; localAt: Date }[];
}

/** The mapped fields of one linked person that changed locally since both sides last agreed. */
export function decidePush(mappings: FieldMapping[], local: LocalSnapshot, assertions: Map<LocalField, Assertion>, now: Date): PushPlan {
  const plan: PushPlan = { fields: {}, agreed: [] };
  for (const m of mappings) {
    if (!pushes(m)) continue;
    const f = m.localField;
    const a = assertions.get(f);
    if (f === 'suppressed') {
      // Only ever towards suppressed: an opt-out the CRM holds is never cleared from here.
      if (local.suppressed && !(a && truthy(a.syncedValue))) {
        plan.fields[m.remoteField] = true;
        plan.agreed.push({ field: f, value: true, localAt: local.at[f] ?? now });
      }
      continue;
    }
    const lv = local.values[f];
    if (blank(lv)) continue; // never blanks a CRM field
    if (a && sameValue(lv, a.syncedValue)) continue;
    const la = local.at[f] ?? now;
    if (a?.remoteAt && a.remoteAt.getTime() > la.getTime()) continue; // the CRM asserted later: pull takes it
    plan.fields[m.remoteField] = lv;
    plan.agreed.push({ field: f, value: lv, localAt: la });
  }
  return plan;
}
