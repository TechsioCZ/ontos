import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Context, Effect, Schema } from 'effect';

import { CommerceCustomerGroupSchema } from '../../shared/domain/group-contract.ts';
import type { CommerceCustomerGroup } from '../../shared/domain/group-contract.ts';
import { CustomerGroupPersistenceUnavailable } from '../../shared/domain/group-errors.ts';
import type { CustomerGroupPersistence } from '../../shared/domain/group-service.ts';
import { listCustomerGroupStaffPage } from '../persistence/group-persistence.ts';
import type { CustomerGroupScopedRoutineInvoker } from '../persistence/group-persistence.ts';
import {
  backfillCustomerGroupStaffIndexEntry,
  customerGroupStaffIndexUnit,
  upsertCustomerGroupStaffIndexEntry,
} from '../search/customer-group.staff-index.ts';
import type { CustomerGroupStaffIndexEntry } from '../search/customer-group.staff-index.ts';

/*
 * The Customer Group unit (`commerce.customer-context.customer-group`) of the OntOS Search staff corpus, decided under
 * the Customer Group detail read `commerce.customer-context.customer-group.read` of the group's Legal Entity: its
 * current name (title and hit title), description (secondary), purpose and membership criteria (body) and business
 * code (exact code). Creating, updating, archiving and reactivating a group write its entry in the same transaction;
 * an archived group stays readable, so it stays findable.
 */

/** Every indexed fact is shown by the detail read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;

/** The system principal the first build runs as; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';
const FIRST_BUILD_PAGE_SIZE = 200;

const shown = (value: string) => ({ grants: SHOWN, value });

/** One Customer Group with the Legal Entity it belongs to. */
export interface CustomerGroupInLegalEntity {
  readonly group: CommerceCustomerGroup;
  readonly legalEntityId: string;
}

/** The staff entry of one Customer Group of `legalEntityId`. */
export const customerGroupStaffIndexEntry = ({
  group,
  legalEntityId,
}: CustomerGroupInLegalEntity): CustomerGroupStaffIndexEntry => {
  const definition = group.currentDefinition;
  return {
    fields: {
      businessCode: [shown(group.businessCode)],
      description: shown(definition.description),
      membershipCriteria: shown(definition.membershipCriteria),
      name: shown(definition.name),
      purpose: shown(definition.purpose),
    },
    legalEntityId,
    listAccess: { recordKey: group.groupRef.resourceId },
    resourceId: group.groupRef.resourceId,
    title: definition.name,
    version: String(group.revision),
  };
};

const unavailable = (failure: CoreSearchStaffWriteFailure | { readonly _tag: string }) =>
  new CustomerGroupPersistenceUnavailable({
    code: 'customer_group_persistence_unavailable',
    reason: `Customer Group staff search indexing is temporarily unavailable (${failure._tag})`,
  });

/** A group an outcome carries, when the write left one. */
/** What a group write answers: a tagged outcome, carrying the group when the write left one. */
interface CustomerGroupWriteOutcome {
  readonly _tag: string;
  readonly group?: unknown;
}

const groupOf = (outcome: CustomerGroupWriteOutcome): CommerceCustomerGroup | undefined =>
  Schema.is(CommerceCustomerGroupSchema)(outcome.group) ? outcome.group : undefined;

/**
 * The Customer Group persistence of the group Actions: every create, update, archive and reactivation that leaves a
 * group writes its staff entry in the same transaction, on the staff writers the Action runtime provides. A refused
 * staff write fails the Action, so the group and its entry commit or roll back together.
 */
export const customerGroupStaffSearchedPersistence = Effect.fn('CustomerGroupStaffIndex.persistence')(
  function* customerGroupStaffSearchedPersistence(
    transaction: CustomerGroupScopedRoutineInvoker,
    scope: OperationalScope,
    legalEntityId: string,
    persistence: CustomerGroupPersistence,
  ): Effect.fn.Return<CustomerGroupPersistence, never, CoreSearchStaffWriters> {
    const writers = yield* CoreSearchStaffWriters;
    const writeEntry = (outcome: CustomerGroupWriteOutcome) => {
      const group = groupOf(outcome);
      return group === undefined
        ? Effect.void
        : withStaffWriterOf(
            { invoke: transaction.invoke, scope: { legalEntityId, tenantId: scope.tenantId } },
            upsertCustomerGroupStaffIndexEntry(customerGroupStaffIndexEntry({ group, legalEntityId }), scope),
          ).pipe(
            Effect.tapError((failure) =>
              Effect.logWarning('A Customer Group staff search write failed').pipe(
                Effect.annotateLogs({ staffSearchFailure: failure._tag }),
              ),
            ),
            Effect.mapError(unavailable),
            Effect.asVoid,
            Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
          );
    };
    const searched: CustomerGroupPersistence = {
      ...persistence,
      archive: (command) => persistence.archive(command).pipe(Effect.tap(writeEntry)),
      create: (command) => persistence.create(command).pipe(Effect.tap(writeEntry)),
      reactivate: (command) => persistence.reactivate(command).pipe(Effect.tap(writeEntry)),
      update: (command) => persistence.update(command).pipe(Effect.tap(writeEntry)),
    };
    return Object.freeze(searched);
  },
);

/** The first build of the Customer Group unit in every Tenant Core provisioned it in, Legal Entity by Legal Entity. */
export const CustomerGroupStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (entry: CustomerGroupInLegalEntity, rebuildEpoch, scope) =>
    backfillCustomerGroupStaffIndexEntry(customerGroupStaffIndexEntry(entry), rebuildEpoch, scope),
  companyScoped: true,
  pageSize: FIRST_BUILD_PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: (transaction, afterCustomerGroupId, limit) =>
    listCustomerGroupStaffPage(transaction, afterCustomerGroupId, limit).pipe(
      Effect.map((groups) => groups.map((group) => ({ group, legalEntityId: transaction.scope.legalEntityId ?? '' }))),
    ),
  resourceId: ({ group }) => group.groupRef.resourceId,
  unit: customerGroupStaffIndexUnit,
});
