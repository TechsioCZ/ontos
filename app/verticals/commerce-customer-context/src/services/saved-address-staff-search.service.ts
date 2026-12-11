import type {
  OperationalScope,
  OwnerAccessFacts,
  OwnerAuthorizationDecision,
  OwnerAuthorizationOutcome,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { OwnerAuthorizationOverlay, ReadHandlerUnavailable } from '@app/core-runtime';
import { staffOwnerFirstBuildSweep } from '@app/core-runtime/search/foundation/staff-first-build';
import {
  CORE_SEARCH_STAFF_VISIBILITY_MAX_REFS,
  coreSearchStaffVisibilityKey,
} from '@app/core-runtime/search/foundation/staff-visibility';
import type {
  CoreSearchStaffVisibilityRef,
  CoreSearchStaffVisibilityRequest,
  CoreSearchStaffVisibilityResponse,
} from '@app/core-runtime/search/foundation/staff-visibility';
import { Clock, DateTime, Effect, Option, Predicate } from 'effect';

import { counterpartyOwnerFacts, retailOwnerFacts } from '../actions/owner-access-facts.ts';
import {
  findSavedAddressStaffRows,
  listSavedAddressStaffPage,
  SAVED_ADDRESS_STAFF_SEARCH_MAX_ROWS,
} from '../persistence/saved-address-staff-search.ts';
import type { SavedAddressStaffRow } from '../persistence/saved-address-staff-search.ts';
import {
  backfillSavedAddressStaffIndexEntry,
  savedAddressStaffIndexUnit,
} from '../search/saved-address.staff-index.ts';
import { savedAddressStaffIndexEntry } from './saved-address-staff-index.service.ts';

/*
 * The read side of the Saved Address staff unit, kept out of the address Actions (and so out of the outbox worker):
 * its first build, Legal Entity by Legal Entity, and the batched staff visibility read's owner decision, by the
 * Saved Address detail read's owner rule (the Counterparty's address-book grant or the Retail Portal binding).
 */

const SAVED_ADDRESS_RESOURCE_TYPE = savedAddressStaffIndexUnit.resourceType;
const SAVED_ADDRESS_DETAIL_OPERATION = 'commerce.customer-context.api.saved-address-detail';
const SAVED_ADDRESS_READ_CAPABILITY = 'commerce.customer-context.saved-address.read';
const MODULE_KEY = 'commerce.customer-context';

/** The system principal the first build runs as; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';

const unavailable = (failure?: { readonly _tag: string }) =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason:
      failure === undefined
        ? 'Commerce Customer Context staff search is temporarily unavailable'
        : `Commerce Customer Context staff search is temporarily unavailable (${failure._tag})`,
  });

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
    ? counterpartyOwnerFacts(
        Option.getOrElse(row.counterparty_resource_id, () => ''),
        scope.trustedStorefrontId,
      )
    : retailOwnerFacts(row.customer_profile_id, 'retail.address_book.use');

/**
 * The batched OntOS Search staff visibility of Commerce Customer Context, in the read's own transaction: of the asked
 * Saved Addresses, those of the selected Legal Entity that are active and whose address-book profile's owner rule
 * admits the caller, exactly as the Saved Address detail read decides it. Any other asked record stays hidden; an
 * owner decision that cannot be taken fails the read, never a wider answer.
 */
export const staffSearchVisibilityServicesForTransaction = Effect.fn('CommerceCustomerContextStaffSearch.services')(
  function* staffSearchVisibilityServicesForTransaction(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
  ) {
    const overlay = yield* OwnerAuthorizationOverlay;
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
  },
);
