/**
 * Whether an Outbox delivery has a live consumer: the claim's own eligibility terms, in a leaf module so that the
 * claim, the drain's pre-flight and the release carry-over (`carry-over.ts`) ask exactly the same question.
 */
import { and, eq, inArray, or, sql } from 'drizzle-orm';

import { outboxDeliveries, outboxMessages, tenantModuleStates, tenants } from '../db/schema.ts';
import { tenantStatesAllowingAccess } from '../modules/module-state-access.ts';

const BACKGROUND_ELIGIBLE_STATES = tenantStatesAllowingAccess('background');
/** The same states as a comma-separated SQL list, for the eligibility predicate's `in (…)`. */
const BACKGROUND_ELIGIBLE_STATE_LIST = sql.join(
  BACKGROUND_ELIGIBLE_STATES.map((state) => sql`${state}`),
  sql`, `,
);
/**
 * A background-eligible consumer of the message's tenant; shared by the claim and its idle probe.
 *
 * A tenant module's own worker is claimed only where that module is installed and background-eligible. Core's own
 * system work (`isCoreSystemOutboxSubscription`: a `core.*` producer and consumer with a system entrypoint) has no
 * such row to wait for: Core is not an installable tenant module, so nothing ever writes `core.authorization` or
 * `core.identity` into `core.tenant_module_states`. Requiring one made every core-system delivery unclaimable —
 * never attempted, pending for ever, and an Outbox drain that can never finish. The tenant fence is unchanged:
 * {@link activeMessageTenant} still admits work only for an active tenant, and the worker's own entrypoint
 * authorization and attested claim still decide what it may do.
 *
 * This is a predicate rather than a join for the reason {@link activeMessageTenant} gives: `.for('update')` locks
 * every row named in the claim's FROM list, and a module state is written by ordinary module-state Actions. A claim
 * and a concurrent deactivation are serialized by their commits either way — a claim that commits just before a
 * deactivation is the same as one that commits just after it.
 */
export const backgroundEligibleConsumer = (coreSystemConsumers: readonly OutboxConsumerKey[]) =>
  or(
    // Each core-system key is paired with the consumer module it belongs to, so a delivery is never admitted on a
    // worker key alone: the row must name both, exactly as the approved subscription does.
    coreSystemConsumers.length === 0
      ? undefined
      : or(
          ...coreSystemConsumers.map(({ consumerModuleKey, workerKey }) =>
            and(eq(outboxDeliveries.workerKey, workerKey), eq(outboxDeliveries.consumerModuleKey, consumerModuleKey)),
          ),
        ),
    sql`exists (select 1 from ${tenantModuleStates} where ${tenantModuleStates.tenantId} = ${outboxMessages.tenantId} and ${tenantModuleStates.moduleKey} = ${outboxDeliveries.consumerModuleKey} and ${tenantModuleStates.state} in (${BACKGROUND_ELIGIBLE_STATE_LIST}))`,
  );

/**
 * Some active tenant runs the delivery's consumer module at all. {@link backgroundEligibleConsumer} implies it, and it
 * reads the delivery alone: the module list is read once per statement, so a queue of a paused module is passed over
 * without looking up the message of each delivery.
 */
export const consumerRunsForSomeTenant = (coreSystemConsumers: readonly OutboxConsumerKey[]) =>
  or(
    coreSystemConsumers.length === 0
      ? undefined
      : inArray(
          outboxDeliveries.workerKey,
          coreSystemConsumers.map(({ workerKey }) => workerKey),
        ),
    sql`${outboxDeliveries.consumerModuleKey} = any(array(select ${tenantModuleStates.moduleKey} from ${tenantModuleStates} inner join ${tenants} on ${tenants.tenantId} = ${tenantModuleStates.tenantId} where ${tenants.status} = 'active' and ${tenantModuleStates.state} in (${BACKGROUND_ELIGIBLE_STATE_LIST})))`,
  );

/** One approved core-system subscription's identity in the claim: its worker key and the module that consumes it. */
export interface OutboxConsumerKey {
  readonly consumerModuleKey: string;
  readonly workerKey: string;
}

// A tenant that is no longer active must not have background work claimed at all. This is a predicate rather than a
// join on purpose: `.for('update')` in the claim locks every row named in the FROM list, and every owner write holds its
// `core.tenants` row to commit while every insert that references the tenant shares it, so joining it would make claim
// transactions contend with ordinary writes. Keeping ineligible deliveries pending means resuming the work resumes with
// the tenant; for an archived tenant, which is terminal, they stay pending rather than being retried, and cancelling
// them belongs with the archive procedure that changes the status.
export const activeMessageTenant = sql`exists (select 1 from ${tenants} where ${tenants.tenantId} = ${outboxMessages.tenantId} and ${tenants.status} = 'active')`;
