import { BulkOwnerActionItemKeySchema } from '@app/shared-contracts/bulk-owner-action';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, Effect, Predicate } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { invocationRecordingCost } from '../../../../packages/core-runtime/tests/support/invocation-recording-cost.ts';
import type { CounterpartyCustomerOnboardPayloadSchema } from '../../shared/actions/counterparty-customer-onboard.ts';
import type { OnboardCounterpartyCustomersBulkPayloadSchema } from '../../shared/actions/onboard-counterparty-customers-bulk.ts';
import type {
  CreatePartiesBulkPayloadSchema,
  CreatePartiesBulkResult,
} from '../../shared/actions/create-parties-bulk.ts';
import {
  OrganizationBusinessCounterpartyContextReason,
  OrganizationBusinessSourceStatement,
} from '../../shared/apis/organization-record-facts.ts';
import type { PartyCandidateSchema } from '../../shared/domain/identity-contracts.ts';
import type { PartyRef } from '../../shared/resources/party.ts';
import { counterpartyCustomerOnboardAction } from '../../src/actions/counterparty-customer-onboard.action.ts';
import { createPartiesBulkAction } from '../../src/actions/create-parties-bulk.action.ts';
import { createPartyAction } from '../../src/actions/create-party.action.ts';
import { onboardCounterpartyCustomersBulkAction } from '../../src/actions/onboard-counterparty-customers-bulk.action.ts';
import { bulkSource, makeSourceActionRuntime, PRIVACY_QUESTION } from '../support/source-action-runtime.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const instant = '2020-01-01T00:00:00.000Z';
/** Distinct company numbers with a valid check digit. */
const companyNumbers = Array.from({ length: 48 }, (_, index) => {
  const digits = String(1_000_000 + index * 37);
  const sum = [...digits].reduce((total, digit, place) => total + Number(digit) * (8 - place), 0);
  return `${digits}${(11 - (sum % 11)) % 10}`;
});
const IDENTITY_LOCK = 'party_identity_lock_anchor';

interface Customer {
  readonly candidate: typeof PartyCandidateSchema.Encoded;
  readonly itemKey: string;
  readonly recordId: string;
}
const customer = (index: number): Customer => {
  const recordId = `bulk-${index}`;
  const companyNumber = companyNumbers[index] ?? '';
  const businessName = `Bulk customer ${index}`;
  return {
    candidate: {
      businessName,
      evidenceRefs: [],
      officialIdentifiers: [
        { identifierType: 'ICO', value: companyNumber },
        { identifierType: 'CZ_DIC', value: `CZ${companyNumber}` },
      ],
      partyType: 'ORGANIZATION',
      provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: bulkSource.routeRef },
      subjectEvidence: [
        {
          kind: 'CLIENT_SOURCE_ASSERTION',
          observedSubject: 'ORGANIZATION',
          occurrenceId: `${recordId}-a`,
          recordId,
          source: bulkSource,
          sourceObservedAt: instant,
          statement: OrganizationBusinessSourceStatement,
          subjectKey: recordId,
        },
      ],
      validFrom: instant,
    },
    itemKey: `effect-${recordId}`,
    recordId,
  };
};
const customers = (from: number, count: number) => Array.from({ length: count }, (_, index) => customer(from + index));
type CreateBulkPayload = typeof CreatePartiesBulkPayloadSchema.Encoded;
const createItems = (group: readonly Customer[]): CreateBulkPayload => ({
  items: group.map(({ candidate, itemKey }) => ({ itemKey, payload: { candidate } })),
});
const onboarding = (
  { recordId }: Customer,
  partyRef: PartyRef,
): typeof CounterpartyCustomerOnboardPayloadSchema.Encoded => ({
  counterpartyProvenance: {
    evidenceReference: recordId,
    method: 'APPROVED_COMMERCIAL_RELATIONSHIP',
    reason: OrganizationBusinessCounterpartyContextReason,
    source: bulkSource.routeRef,
  },
  customerEvidence: {
    evidenceReference: recordId,
    method: 'APPROVED_PURCHASING_RELATIONSHIP',
    source: bulkSource.routeRef,
  },
  partyRef,
  sourceReference: { occurrenceId: `${recordId}-a`, recordId, source: bulkSource },
  validFrom: instant,
});
type OnboardBulkPayload = typeof OnboardCounterpartyCustomersBulkPayloadSchema.Encoded;
const onboardItems = (group: readonly Customer[], created: CreatePartiesBulkResult): OnboardBulkPayload => ({
  items: group.map((one, index) => {
    const answer = created.items[index];
    assert.isOk(answer?.outcome === 'COMPLETED' && answer.result.outcome === 'CREATED');
    return { itemKey: `${one.itemKey}-onboard`, payload: onboarding(one, answer.result.partyRef) };
  }),
});

const transport = (idempotencyKey: string) => ({ correlationId: `bulk-${idempotencyKey}`, idempotencyKey });

const makeSuite = Effect.gen(function* makeSuite() {
  const fixture = yield* makeSourceActionRuntime();
  const { admin, events, principal, runtime, services, tenantId } = fixture;
  const measure = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.gen(function* measured() {
      events.length = 0;
      const value = yield* effect;
      // The last lock belongs to the last command, so a question after it was asked while the tenant's writers waited.
      const locked = events.findLastIndex((event) => event.includes(IDENTITY_LOCK));
      return {
        cost: {
          identityLocks: events.filter((event) => event.includes(IDENTITY_LOCK)).length,
          privacy: events.filter((event) => event === PRIVACY_QUESTION).length,
          privacyUnderLock: events.slice(locked === -1 ? events.length : locked).filter((e) => e === PRIVACY_QUESTION)
            .length,
          ...invocationRecordingCost(events.filter((event) => event !== PRIVACY_QUESTION)),
        },
        value,
      };
    });
  const createBulk = (payload: CreateBulkPayload, key: string) =>
    runtime
      .runAction({
        payload,
        principal,
        registration: createPartiesBulkAction,
        savedReply: 'answer',
        transport: transport(key),
      })
      .pipe(Effect.provideContext(services));
  const onboardBulk = (payload: OnboardBulkPayload, key: string) =>
    runtime
      .runAction({
        payload,
        principal,
        registration: onboardCounterpartyCustomersBulkAction,
        savedReply: 'answer',
        transport: transport(key),
      })
      .pipe(Effect.provideContext(services));
  const createOne = (payload: CreateBulkPayload['items'][number]) =>
    runtime
      .runAction({
        payload: payload.payload,
        principal,
        registration: createPartyAction,
        transport: transport(payload.itemKey),
      })
      .pipe(Effect.provideContext(services));
  const onboardOne = (item: OnboardBulkPayload['items'][number]) =>
    runtime
      .runAction({
        payload: item.payload,
        principal,
        registration: counterpartyCustomerOnboardAction,
        transport: transport(item.itemKey),
      })
      .pipe(Effect.provideContext(services));
  /** Everything the tenant's owner and Core keep of its customers. */
  const written = Effect.gen(function* written() {
    const [row] = yield* admin<{
      readonly accesses: number;
      readonly audits: number;
      readonly counterparties: number;
      readonly events: number;
      readonly invocations: number;
      readonly outbox: number;
      readonly parties: number;
      readonly receipts: number;
    }>`select
      (select count(*)::int from core.data_access_events where tenant_id = ${tenantId}::uuid) as accesses,
      (select count(*)::int from core.audit_events where tenant_id = ${tenantId}::uuid and event_type = 'action.executed') as audits,
      (select count(*)::int from party.counterparties where tenant_id = ${tenantId}::uuid) as counterparties,
      (select count(*)::int from core.domain_events where tenant_id = ${tenantId}::uuid) as events,
      (select count(*)::int from core.action_invocations where tenant_id = ${tenantId}::uuid) as invocations,
      (select count(*)::int from core.outbox_messages where tenant_id = ${tenantId}::uuid) as outbox,
      (select count(*)::int from party.parties where tenant_id = ${tenantId}::uuid) as parties,
      (select count(*)::int from party.party_source_effect_receipts where tenant_id = ${tenantId}::uuid) as receipts`;
    assert.isOk(row);
    return row;
  });
  return { ...fixture, createBulk, createOne, measure, onboardBulk, onboardOne, written };
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Bulk customer Actions',
  (suite) => {
    suite.effect('sixteen customers cost one call per step and end as sixteen single calls end', () =>
      Effect.gen(function* sixteenCustomers() {
        const { createBulk, createOne, measure, onboardBulk, onboardOne, written } = yield* makeSuite;
        const singles = customers(0, 16);
        const singleItems = createItems(singles);
        const createSingles = yield* measure(Effect.forEach(singleItems.items, createOne, { concurrency: 1 }));
        const singleOnboarding = onboardItems(singles, {
          items: createSingles.value.map((result, index) => ({
            itemKey: BulkOwnerActionItemKeySchema.make(singles[index]?.itemKey ?? ''),
            outcome: 'COMPLETED' as const,
            result,
          })),
        });
        const onboardSingles = yield* measure(Effect.forEach(singleOnboarding.items, onboardOne, { concurrency: 1 }));
        const afterSingles = yield* written;

        const bulk = customers(16, 16);
        const createdBulk = yield* measure(createBulk(createItems(bulk), 'create-16'));
        const onboardedBulk = yield* measure(onboardBulk(onboardItems(bulk, createdBulk.value), 'onboard-16'));
        const afterBulk = yield* written;

        expect(createdBulk.value.items.map(({ itemKey }) => itemKey)).toEqual(bulk.map(({ itemKey }) => itemKey));
        expect(onboardedBulk.value.items.every(({ outcome }) => outcome === 'COMPLETED')).toBe(true);
        // The same rows, events, messages and access evidence per customer; one invocation and one audit record per call.
        expect(afterBulk).toEqual({
          ...Object.fromEntries(Object.entries(afterSingles).map(([key, count]) => [key, count * 2])),
          audits: afterSingles.audits + 2,
          invocations: afterSingles.invocations + 2,
        });
        // Sixteen onboardings alone took the tenant's identity lock thirty-two times and waited for Privacy between them.
        // The statements include Core's bookkeeping, which a bulk call pays once; what is left per customer is the owner's.
        // Each call records its invocation in one statement, and none looks its key up in another.
        // Each call locks its access fences, a create the tenant's and an onboarding also the company's, and each lock
        // resolves its scope in the same statement.
        expect({
          create: { bulk: createdBulk.cost, singles: createSingles.cost },
          onboard: { bulk: onboardedBulk.cost, singles: onboardSingles.cost },
        }).toEqual({
          create: {
            bulk: {
              identityLocks: 1,
              privacy: 16,
              privacyUnderLock: 0,
              invocationLookups: 0,
              invocationRecordings: 1,
              otherStatements: 358,
            },
            singles: {
              identityLocks: 16,
              privacy: 16,
              privacyUnderLock: 0,
              invocationLookups: 0,
              invocationRecordings: 16,
              otherStatements: 688,
            },
          },
          onboard: {
            bulk: {
              identityLocks: 1,
              privacy: 32,
              privacyUnderLock: 0,
              invocationLookups: 0,
              invocationRecordings: 1,
              otherStatements: 295,
            },
            singles: {
              identityLocks: 32,
              privacy: 32,
              privacyUnderLock: 0,
              invocationLookups: 0,
              invocationRecordings: 16,
              otherStatements: 656,
            },
          },
        });
      }),
    );

    suite.effect(
      'one refused item leaves the other fifteen applied, and a resent call answers the same without a write',
      () =>
        Effect.gen(function* oneRefused() {
          const { createBulk, onboardBulk, scriptPrivacy, written } = yield* makeSuite;
          const group = customers(32, 16);
          const refused = group.find((_, index) => index === 5);
          assert.isOk(refused);
          scriptPrivacy((recordId) => (recordId === refused.recordId ? 'DENIED' : 'ORGANIZATION_BUSINESS_ALLOWED'));
          const created = yield* createBulk(createItems(group), 'refused-create');
          expect(created.items[5]).toMatchObject({
            itemKey: refused.itemKey,
            outcome: 'REFUSED',
            refusal: { _tag: 'PartyEvidenceInsufficient', reason: 'client_source_privacy_denied' },
          });
          expect(created.items.filter(({ outcome }) => outcome === 'COMPLETED')).toHaveLength(15);
          const afterCreate = yield* written;
          expect(afterCreate).toMatchObject({
            accesses: 15,
            audits: 1,
            events: 15,
            invocations: 1,
            outbox: 15,
            parties: 15,
          });

          // The reply was lost: Core gives the committed one again for the same key and request, whatever Privacy says now.
          scriptPrivacy(() => 'ORGANIZATION_BUSINESS_ALLOWED');
          expect(yield* createBulk(createItems(group), 'refused-create')).toEqual(created);
          expect(yield* written).toEqual(afterCreate);
          const otherRequest = yield* createBulk(createItems(group.slice(1)), 'refused-create').pipe(Effect.flip);
          expect(Predicate.isTagged(otherRequest, 'ActionRequestHashConflict')).toBe(true);

          // Under another key the owner still knows each source record: only the customer it refused before is created now.
          const otherKey = yield* createBulk(createItems(group), 'refused-create-other-key');
          expect(otherKey.items.filter((_, index) => index !== 5)).toEqual(
            created.items.filter((_, index) => index !== 5),
          );
          expect(otherKey.items[5]).toMatchObject({ outcome: 'COMPLETED', result: { outcome: 'CREATED' } });
          expect(yield* written).toMatchObject({ events: 16, invocations: 2, outbox: 16, parties: 16 });

          const kept = group.filter((one) => one !== refused);
          const items = onboardItems(kept, { items: created.items.filter(({ outcome }) => outcome === 'COMPLETED') });
          const [first, ...rest] = items.items;
          assert.isOk(first);
          const unknownParty = {
            ...first,
            payload: {
              ...first.payload,
              partyRef: { ...first.payload.partyRef, resourceId: 'bd140000-0000-4000-8000-0000000000a1' },
            },
          };
          const onboarded = yield* onboardBulk({ items: [...rest, unknownParty] }, 'refused-onboard');
          expect(onboarded.items.map(({ outcome }) => outcome)).toEqual([...rest.map(() => 'COMPLETED'), 'REFUSED']);
          const afterOnboard = yield* written;
          expect(afterOnboard).toMatchObject({
            counterparties: 14,
            events: 44,
            invocations: 3,
            outbox: 44,
            receipts: 14,
          });
          expect(yield* onboardBulk({ items: [...rest, unknownParty] }, 'refused-onboard')).toEqual(onboarded);
          expect(yield* written).toEqual(afterOnboard);

          // Under another key the owner still knows each onboarded customer: the same references, and nothing written twice.
          const onboardedAgain = yield* onboardBulk({ items: rest }, 'refused-onboard-other-key');
          expect(onboardedAgain.items.map(({ outcome }) => outcome)).toEqual(rest.map(() => 'COMPLETED'));
          const referencesOf = ({ items: answers }: typeof onboarded) =>
            answers.flatMap((answer) =>
              answer.outcome === 'COMPLETED'
                ? [{ counterpartyRef: answer.result.counterpartyRef, rolePeriodRef: answer.result.rolePeriodRef }]
                : [],
            );
          expect(referencesOf(onboardedAgain)).toEqual(referencesOf(onboarded));
          expect(yield* written).toMatchObject({ counterparties: 14, events: 44, invocations: 4, outbox: 44 });
        }),
    );

    suite.effect('an item that failed after its writes is rolled back alone and may be sent again', () =>
      Effect.gen(function* oneUnavailable() {
        const { createBulk, scriptStaffWrites, written } = yield* makeSuite;
        const group = customers(32, 16);
        scriptStaffWrites((write) => write === 4);
        const created = yield* createBulk(createItems(group), 'unavailable-create');
        expect(
          created.items.flatMap(({ outcome }, index) => (outcome === 'COMPLETED' ? [] : [[index, outcome]])),
        ).toEqual([[3, 'UNAVAILABLE']]);
        expect(yield* written).toMatchObject({ accesses: 15, events: 15, outbox: 15, parties: 15 });

        const again = yield* createBulk(createItems(group.slice(3, 4)), 'unavailable-create-again');
        expect(again.items).toMatchObject([{ outcome: 'COMPLETED', result: { outcome: 'CREATED' } }]);
        expect(yield* written).toMatchObject({ accesses: 16, events: 16, outbox: 16, parties: 16 });
      }),
    );

    suite.effect('a call that settled no item commits nothing, and its own key may be sent again', () =>
      Effect.gen(function* nothingSettled() {
        const { createBulk, scriptStaffWrites, written } = yield* makeSuite;
        const items = createItems(customers(32, 2));
        scriptStaffWrites(() => true);
        const failed = yield* createBulk(items, 'nothing').pipe(Effect.flip);
        expect(Predicate.isTagged(failed, 'PartyPersistenceUnavailable')).toBe(true);
        expect(yield* written).toMatchObject({ accesses: 0, events: 0, outbox: 0, parties: 0 });
        scriptStaffWrites(() => false);
        expect((yield* createBulk(items, 'nothing')).items.map(({ outcome }) => outcome)).toEqual([
          'COMPLETED',
          'COMPLETED',
        ]);
        expect(yield* written).toMatchObject({ accesses: 2, events: 2, outbox: 2, parties: 2 });
      }),
    );
  },
);
