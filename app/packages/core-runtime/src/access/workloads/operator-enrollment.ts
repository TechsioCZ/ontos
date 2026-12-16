import type { PrincipalKind, PrincipalStatus } from '../../db/schema.ts';
import type { WorkloadBindingStatus } from './store.ts';

/*
 * What the operator enrollments of a storefront's service Principals decide from: the Current facts about one
 * Principal of one Tenant, without I/O. `operator-enrollment-persistence.ts` reads them.
 */

export interface OperatorEnrollmentBinding {
  readonly bindingId: string;
  readonly status: WorkloadBindingStatus;
  readonly workloadKey: string;
}

/** What Core holds about the named Principal in the named Tenant now. */
export interface OperatorEnrollmentFacts {
  readonly bindings: readonly OperatorEnrollmentBinding[];
  /** Whether the Principal has an API key that was not revoked. */
  readonly hasApiKey: boolean;
  readonly principal: { readonly kind: PrincipalKind; readonly status: PrincipalStatus } | null;
  readonly tenantStatus: string | null;
}

/** The workload keys of the Principal's bindings in one status. */
export const workloadKeysWithStatus = (
  facts: Pick<OperatorEnrollmentFacts, 'bindings'>,
  wanted: WorkloadBindingStatus,
): ReadonlySet<string> =>
  new Set(facts.bindings.flatMap(({ status, workloadKey }) => (status === wanted ? [workloadKey] : [])));

export interface OperatorEnrollmentReceipt {
  /** The workloads the Principal holds an active binding of after the run. */
  readonly activeWorkloads: readonly string[];
  /** The workloads this run bound or revoked; none when the Principal already was as asked. */
  readonly changedWorkloads: readonly string[];
}

export const operatorEnrollmentReceipt = (
  facts: Pick<OperatorEnrollmentFacts, 'bindings'>,
  action: 'register' | 'revoke',
  written: readonly { readonly workloadKey: string }[],
): OperatorEnrollmentReceipt => {
  const changedWorkloads = written.map(({ workloadKey }) => workloadKey);
  const held = workloadKeysWithStatus(facts, 'active');
  const changed = new Set(changedWorkloads);
  const active = action === 'register' ? held.union(changed) : held.difference(changed);
  return { activeWorkloads: [...active].toSorted((left, right) => left.localeCompare(right)), changedWorkloads };
};
