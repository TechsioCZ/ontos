import { and, eq, inArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';

import { CoreDatabase } from '../../../db/client.ts';
import { tenantModuleStates, tenants } from '../../../db/schema.ts';
import type { CoreTransaction } from '../../../db/types.ts';
import { tenantStatesAllowingAccess } from '../../../modules/module-state-gate.ts';
import type { AccessChangeItem } from '../../model.ts';
import type { AccessChangesDatabase } from './drizzle-store.ts';
import { durable, readTenantChanges, writeChangeItem } from './drizzle-store.ts';
import type { AccessChangesStoreError } from './errors/index.ts';
import { storeConflict } from './errors/index.ts';
import type { AccessChangesState } from './store.ts';

/*
 * What the release publication job reads and writes per tenant. It is a separate service from the
 * Novinky store so no request composition can publish items: only the promotion job composes it, over
 * the administrative identity that also runs the migrations. It has no acting person, so it records
 * pending items only — never a role, a revision, a decision or an assignment.
 */

/** Module states that still offer the module's data; anything narrower is not installed (O7). */
const INSTALLED_MODULE_STATES = tenantStatesAllowingAccess('read');

export interface AccessReleaseTenant extends Pick<AccessChangesState, 'items' | 'revisions' | 'roles'> {
  readonly installedModuleKeys: ReadonlySet<string>;
}

export interface AccessReleasePublicationStoreService {
  readonly loadTenant: (tenantId: string) => Effect.Effect<AccessReleaseTenant, AccessChangesStoreError>;
  readonly loadTenants: () => Effect.Effect<
    readonly { readonly follows: boolean; readonly tenantId: string }[],
    AccessChangesStoreError
  >;
  /** Records pending items; one already recorded stays as it was, decided or not. Returns how many are new. */
  readonly recordItems: (
    tenantId: string,
    items: readonly AccessChangeItem[],
  ) => Effect.Effect<number, AccessChangesStoreError>;
}

export class AccessReleasePublicationStore extends Context.Service<
  AccessReleasePublicationStore,
  AccessReleasePublicationStoreService
>()('@app/core-runtime/access/changes/persistence/publication-store/AccessReleasePublicationStore') {}

const readReleaseTenant = Effect.fn('AccessReleasePublicationStore.readTenant')(function* readReleaseTenantEffect(
  transaction: CoreTransaction,
  tenantId: string,
) {
  const [state, installed] = yield* Effect.all(
    [
      readTenantChanges(transaction, { tenantId }),
      transaction
        .select({ moduleKey: tenantModuleStates.moduleKey })
        .from(tenantModuleStates)
        .where(
          and(
            eq(tenantModuleStates.tenantId, tenantId),
            inArray(tenantModuleStates.state, [...INSTALLED_MODULE_STATES]),
          ),
        ),
    ],
    // One transaction holds one connection, so the two reads are ordered on purpose.
    { concurrency: 1 },
  );
  const tenant: AccessReleaseTenant = {
    installedModuleKeys: new Set(installed.map(({ moduleKey }) => moduleKey)),
    items: state.items,
    revisions: state.revisions,
    roles: state.roles,
  };
  return tenant;
});

export const makeAccessReleasePublicationStore = (
  database: AccessChangesDatabase,
): AccessReleasePublicationStoreService => {
  /** One transaction with the tenant installed, which the tables' row security reads. */
  const inTenant = <Value, Failure>(
    tenantId: string,
    body: (transaction: CoreTransaction) => Effect.Effect<Value, Failure>,
  ) =>
    database.executor.transaction((transaction) =>
      transaction
        .execute(
          sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
          'objects',
        )
        .pipe(Effect.andThen(() => body(transaction))),
    );

  const loadTenants: AccessReleasePublicationStoreService['loadTenants'] = Effect.fn(
    'AccessReleasePublicationStore.loadTenants',
  )(function* loadTenantsEffect() {
    const rows = yield* durable(
      database.executor
        .selectDistinct({
          moduleTenantId: tenantModuleStates.tenantId,
          status: tenants.status,
          tenantId: tenants.tenantId,
        })
        .from(tenants)
        .leftJoin(tenantModuleStates, eq(tenantModuleStates.tenantId, tenants.tenantId))
        .orderBy(tenants.tenantId),
    );
    // All tenants retain their release history. Only active ones with module state run the follow step.
    return rows.map(({ moduleTenantId, status, tenantId }) => ({
      follows: status === 'active' && moduleTenantId !== null,
      tenantId,
    }));
  });

  const loadTenant: AccessReleasePublicationStoreService['loadTenant'] = Effect.fn(
    'AccessReleasePublicationStore.loadTenant',
  )(function* loadTenantEffect(tenantId: string) {
    return yield* durable(inTenant(tenantId, (transaction) => readReleaseTenant(transaction, tenantId)));
  });

  const recordItems: AccessReleasePublicationStoreService['recordItems'] = Effect.fn(
    'AccessReleasePublicationStore.recordItems',
  )(function* recordItemsEffect(tenantId: string, items: readonly AccessChangeItem[]) {
    const foreign = items.find((item) => item.tenantId !== tenantId || item.status !== 'pending');
    if (foreign !== undefined) {
      return yield* storeConflict(
        'access_changes_item_not_pending',
        `item ${foreign.id} is not a pending item of tenant ${tenantId}`,
      );
    }
    const inserted = yield* durable(
      inTenant(tenantId, (transaction) =>
        Effect.forEach(items, (item) => writeChangeItem(transaction, item), { concurrency: 1 }),
      ),
    );
    return inserted.filter(Boolean).length;
  });

  return Object.freeze({ loadTenant, loadTenants, recordItems });
};

export const AccessReleasePublicationStoreLive = Layer.effect(
  AccessReleasePublicationStore,
  Effect.gen(function* accessReleasePublicationStoreLayer() {
    const database = yield* CoreDatabase;
    return makeAccessReleasePublicationStore(database);
  }),
);
