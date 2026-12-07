import { Effect } from 'effect';

/**
 * The identity seam of the pre-handoff step: the ONE place that names its Tenant and intent on every line logged inside it,
 * the gates' and the ports' included (#1636). A worker step has no HTTP middleware to do it, and nothing below repeats it.
 */
export const withStepIdentity = ({ intentId, tenantId }: { readonly intentId: string; readonly tenantId: string }) =>
  Effect.annotateLogs({ intentId, tenantId });
