import type {
  OperationalScope,
  OwnerAccessFacts,
  OwnerAuthorizationDecision,
  OwnerAuthorizationOutcome,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import {
  CORE_SEARCH_STAFF_VISIBILITY_MAX_REFS,
  coreSearchStaffVisibilityKey,
} from '@app/core-runtime/search/foundation/staff-visibility';
import type {
  CoreSearchStaffVisibilityRef,
  CoreSearchStaffVisibilityRequest,
  CoreSearchStaffVisibilityResponse,
} from '@app/core-runtime/search/foundation/staff-visibility';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import { Clock, Context, DateTime, Effect, Option, Predicate } from 'effect';

import { counterpartyOwnerFacts, retailOwnerFacts } from '../actions/owner-access-facts.ts';
import type { addressActionPersistenceForTransaction } from '../persistence/address-persistence.ts';
/* oxlint-disable anti-slop-effect/no-service-constructor-imports -- The staff visibility read decides each candidate by the very owner rule its detail reads run through Core, in its own read transaction; expires: 2027-03-31. */
import { makeCommerceCustomerContextOwnerAuthorizationOverlay } from '../persistence/owner-authorization-overlay.ts';
/* oxlint-enable anti-slop-effect/no-service-constructor-imports */
import {
  findSavedAddressStaffRows,
  listSavedAddressStaffPage,
  SAVED_ADDRESS_STAFF_SEARCH_MAX_ROWS,
} from '../persistence/saved-address-staff-search.ts';
import type { SavedAddressStaffRow } from '../persistence/saved-address-staff-search.ts';
import {
  backfillSavedAddressStaffIndexEntry,
  savedAddressStaffIndexUnit,
  tombstoneSavedAddressStaffIndexEntry,
  upsertSavedAddressStaffIndexEntry,
} from '../search/saved-address.staff-index.ts';
import type { SavedAddressStaffIndexEntry } from '../search/saved-address.staff-index.ts';

/*
 * The Saved Address unit (`commerce.customer-context.saved-address`) of the OntOS Search staff corpus. A Saved
 * Address is decided under the staff detail read `commerce.customer-context.saved-address.read` of the selected Legal
 * Entity, whose personal-data field group governs both indexed texts: the label (title and hit title) and the postal
 * address (secondary). Its visibility also depends on the address-book profile's own grants (the Counterparty's
 * address-book grant or the Retail Portal profile's binding), which Core Access does not evaluate, so the unit is
 * owner-checked: the batched staff visibility read admits each candidate by the same owner rule as the detail read.
 * Adding, updating and removing an address write its entry in the same transaction; a removed address is tombstoned.
 */

/** The address texts are shown to every caller the detail read and its personal-data field group admit. */
const SHOWN = { display: true, match: true } as const;

const SAVED_ADDRESS_RESOURCE_TYPE = savedAddressStaffIndexUnit.resourceType;
const SAVED_ADDRESS_DETAIL_OPERATION = 'commerce.customer-context.api.saved-address-detail';
const SAVED_ADDRESS_READ_CAPABILITY = 'commerce.customer-context.saved-address.read';
const MODULE_KEY = 'commerce.customer-context';

/** The system principal the first build runs as; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';

/** The postal address of a Saved Address as one text, when it has one. */
const postalAddressText = (row: SavedAddressStaffRow): string =>
  [row.address_line_1, row.postal_code, row.city, row.country_code]
    .filter((part): part is string => part !== null && part !== '')
    .join(', ');

/** The hit title of a Saved Address: its label, its postal address, or the kind of entry it is. */
const savedAddressTitle = (row: SavedAddressStaffRow): string => {
  const postal = postalAddressText(row);
  return row.label ?? (postal === '' ? 'Saved address' : postal);
};

/** The staff entry of one active Saved Address. */
export const savedAddressStaffIndexEntry = (row: SavedAddressStaffRow): SavedAddressStaffIndexEntry => {
  const postal = postalAddressText(row);
  const title = savedAddressTitle(row);
  return {
    fields: {
      label: { grants: SHOWN, value: title },
      postalAddress: postal === '' ? undefined : { grants: SHOWN, value: postal },
    },
    legalEntityId: row.legal_entity_id,
    listAccess: { recordKey: row.saved_address_id },
    resourceId: row.saved_address_id,
    title,
    version: String(row.revision),
  };
};

const unavailable = (failure?: { readonly _tag: string }) =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason:
      failure === undefined
        ? 'Commerce Customer Context staff search is temporarily unavailable'
        : `Commerce Customer Context staff search is temporarily unavailable (${failure._tag})`,
  });

/** A refused staff write fails the address change: the address and its entry commit or roll back together. */
const logRefusal = (failure: CoreSearchStaffWriteFailure | { readonly _tag: string }) =>
  Effect.logWarning('A Saved Address staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
  );

/**
 * Writes the staff entry of the Saved Address `savedAddressId` in the business transaction `transaction`, from the
 * address as that transaction left it: an active address is upserted, a removed one tombstoned.
 */
const writeSavedAddressStaffEntry = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  savedAddressId: string,
) =>
  findSavedAddressStaffRows(transaction, [savedAddressId]).pipe(
    Effect.orDie,
    Effect.flatMap(([row]) => {
      if (row === undefined) {
        return Effect.void;
      }
      const write: Effect.Effect<
        unknown,
        CoreSearchStaffWriteFailure | { readonly _tag: string },
        CoreSearchStaffWriters
      > =
        row.lifecycle === 'ACTIVE'
          ? withStaffWriterOf(transaction, upsertSavedAddressStaffIndexEntry(savedAddressStaffIndexEntry(row), scope))
          : withStaffWriterOf(
              transaction,
              tombstoneSavedAddressStaffIndexEntry(
                row.saved_address_id,
                String(row.revision),
                row.legal_entity_id,
                scope,
              ),
            );
      return write.pipe(Effect.asVoid, Effect.tapError(logRefusal), Effect.mapError(unavailable), Effect.orDie);
    }),
  );

type AddressActionPersistence = ReturnType<typeof addressActionPersistenceForTransaction>;

/**
 * The address-book persistence of the address Actions: adding, updating and removing a Saved Address also write its
 * staff entry in the same transaction, on the staff writers the Action runtime provides.
 */
export const savedAddressStaffSearchedPersistence = Effect.fn('SavedAddressStaffIndex.actionPersistence')(
  function* savedAddressStaffSearchedPersistence(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    persistence: AddressActionPersistence,
  ): Effect.fn.Return<AddressActionPersistence, never, CoreSearchStaffWriters> {
    const writers = yield* CoreSearchStaffWriters;
    const writeEntry = ({
      address,
    }: {
      readonly address: { readonly savedAddressRef: { readonly resourceId: string } };
    }) =>
      writeSavedAddressStaffEntry(transaction, scope, address.savedAddressRef.resourceId).pipe(
        Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
      );
    const searched: AddressActionPersistence = {
      ...persistence,
      add: (payload, attribution) => persistence.add(payload, attribution).pipe(Effect.tap(writeEntry)),
      remove: (payload, attribution) => persistence.remove(payload, attribution).pipe(Effect.tap(writeEntry)),
      update: (payload, attribution) => persistence.update(payload, attribution).pipe(Effect.tap(writeEntry)),
    };
    return Object.freeze(searched);
  },
);

/** The first build of the Saved Address unit in every Tenant Core provisioned it in, Legal Entity by Legal Entity. */
export const SavedAddressStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: SavedAddressStaffRow, rebuildEpoch, scope) =>
    row.lifecycle === 'ACTIVE'
      ? backfillSavedAddressStaffIndexEntry(savedAddressStaffIndexEntry(row), rebuildEpoch, scope)
      : Effect.void,
  companyScoped: true,
  pageSize: SAVED_ADDRESS_STAFF_SEARCH_MAX_ROWS,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: listSavedAddressStaffPage,
  resourceId: (row) => row.saved_address_id,
  unit: savedAddressStaffIndexUnit,
});

/** The bare decision of an owner answer: a refusal that names its reasons is a denial. */
const decisionOf = (outcome: OwnerAuthorizationOutcome): OwnerAuthorizationDecision =>
  Predicate.isString(outcome) ? outcome : outcome.decision;

/** An owner decision that cannot be taken fails the visibility read; a denied address stays hidden. */
const admission = (row: SavedAddressStaffRow, decision: OwnerAuthorizationDecision) =>
  decision === 'unavailable'
    ? Effect.fail(unavailable())
    : Effect.succeed(decision === 'allowed' ? Option.some(row.saved_address_id) : Option.none<string>());

/** The owner facts the detail read of a Saved Address publishes for its address-book profile. */
const savedAddressOwnerFacts = (row: SavedAddressStaffRow, scope: OperationalScope): OwnerAccessFacts =>
  row.profile_kind === 'COUNTERPARTY'
    ? counterpartyOwnerFacts(row.counterparty_resource_id ?? '', scope.trustedStorefrontId)
    : retailOwnerFacts(row.customer_profile_id, 'retail.address_book.use');

/**
 * The batched OntOS Search staff visibility of Commerce Customer Context, in the read's own transaction: of the asked
 * Saved Addresses, those of the selected Legal Entity that are active and whose address-book profile's owner rule
 * admits the caller, exactly as the Saved Address detail read decides it. Any other asked record stays hidden; an
 * owner decision that cannot be taken fails the read, never a wider answer.
 */
export const staffSearchVisibilityServicesForTransaction = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) => {
  const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
  const visible = Effect.fn('CommerceCustomerContextStaffSearch.visible')(function* visible(
    request: CoreSearchStaffVisibilityRequest,
  ): Effect.fn.Return<CoreSearchStaffVisibilityResponse, ReadHandlerUnavailable> {
    const asked = request.refs.slice(0, CORE_SEARCH_STAFF_VISIBILITY_MAX_REFS);
    const addressIds = asked.flatMap(({ resourceId, resourceType }) =>
      resourceType === SAVED_ADDRESS_RESOURCE_TYPE ? [resourceId] : [],
    );
    const rows = yield* findSavedAddressStaffRows(transaction, addressIds).pipe(Effect.mapError(unavailable));
    const operationAt = DateTime.makeUnsafe(yield* Clock.currentTimeMillis);
    // One owner decision per address-book profile of the page: its addresses share it.
    const decided = new Map<string, OwnerAuthorizationDecision>();
    const remember = (key: string, decision: OwnerAuthorizationDecision) =>
      Effect.sync(() => {
        decided.set(key, decision);
      });
    const decide = (facts: OwnerAccessFacts) => {
      const key = Object.entries(facts)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([name, value]) => `${name}=${value}`)
        .join('&');
      const known = decided.get(key);
      return known === undefined
        ? overlay
            .authorize(transaction, {
              capabilityKey: SAVED_ADDRESS_READ_CAPABILITY,
              operation: 'read',
              operationAt,
              operationKey: SAVED_ADDRESS_DETAIL_OPERATION,
              ownerFacts: facts,
              owningModuleKey: MODULE_KEY,
              scope,
              targets: [],
            })
            .pipe(
              Effect.map(decisionOf),
              Effect.tap((decision) => remember(key, decision)),
            )
        : Effect.succeed(known);
    };
    const admit = (row: SavedAddressStaffRow) =>
      decide(savedAddressOwnerFacts(row, scope)).pipe(Effect.flatMap((decision) => admission(row, decision)));
    const admitted = yield* Effect.forEach(
      rows,
      (row) => (row.lifecycle === 'ACTIVE' ? admit(row) : Effect.succeed(Option.none<string>())),
      { concurrency: 1 },
    );
    const admittedIds = new Set(admitted.flatMap(Option.toArray));
    const visibleRefs: CoreSearchStaffVisibilityRef[] = asked.filter(
      ({ resourceId, resourceType }) => resourceType === SAVED_ADDRESS_RESOURCE_TYPE && admittedIds.has(resourceId),
    );
    return { visible: [...new Map(visibleRefs.map((ref) => [coreSearchStaffVisibilityKey(ref), ref])).values()] };
  });
  return { visible };
};
