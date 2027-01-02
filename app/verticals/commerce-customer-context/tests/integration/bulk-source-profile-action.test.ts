import { NodeCrypto } from '@effect/platform-node';
import { Layer, Effect, Predicate } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { invocationRecordingCost } from '../../../../packages/core-runtime/tests/support/invocation-recording-cost.ts';
import type { EnsureRetailCustomerProfilesBulkPayloadSchema } from '../../shared/actions/ensure-retail-customer-profiles-bulk.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { ensureRetailCustomerProfileAction } from '../../src/actions/ensure-retail-customer-profile.action.ts';
import { ensureRetailCustomerProfilesBulkAction } from '../../src/actions/ensure-retail-customer-profiles-bulk.action.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import {
  makeSourceProfileActionRuntime,
  OWNER_CALLS,
  profileRegister,
} from '../support/source-profile-action-runtime.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const instant = '2020-01-01T00:00:00.000Z';
const REGISTER_LOCK = 'select pg_advisory_xact_lock(hashtextextended($1::text, 0))';
type BulkPayload = typeof EnsureRetailCustomerProfilesBulkPayloadSchema.Encoded;
type BulkItem = BulkPayload['items'][number];

const ownerCalls: ReadonlySet<string> = new Set(OWNER_CALLS);
const countOwnerCalls = (events: readonly string[]) => events.filter((event) => ownerCalls.has(event)).length;
const transport = (idempotencyKey: string) => ({ correlationId: `bulk-${idempotencyKey}`, idempotencyKey });

const makeSuite = Effect.fn('BulkSourceProfile.suite')(function* makeSuite(sourceSync: boolean) {
  const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, [
    'party-registry',
    'privacy',
  ]);
  const fixture = yield* makeSourceProfileActionRuntime(snapshot, sourceSync);
  const { admin, events, legalEntityId, principal, runtime, services, tenantId } = fixture;
  const customer = (index: number, revision = 1): BulkItem => {
    const recordId = `bulk-${index}`;
    const effect = `effect-${recordId}-${revision}`;
    return {
      itemKey: effect,
      payload: {
        effectiveAt: instant,
        partySourceReference: {
          occurrenceId: `${recordId}-a`,
          recordId,
          source: { issuer: 'party', namespace: 'party', recordType: 'person', routeRef: 'party' },
        },
        source: {
          ...profileRegister,
          effectId: effect,
          occurrenceId: `${recordId}-${revision}`,
          order: revision,
          recordId,
          revision: `r${revision}`,
        },
        subject: {
          kind: 'RETAIL',
          partyRef: {
            moduleId: 'party.registry',
            resourceId: `party-${index}`,
            resourceType: 'party.registry.party',
            tenantId,
          },
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: legalEntityId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
        },
        trigger: 'AUTHORIZED_ONBOARDING',
      },
    };
  };
  const customers = (from: number, count: number, revision?: number): BulkPayload => ({
    items: Array.from({ length: count }, (_, index) => customer(from + index, revision)),
  });
  const measure = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.gen(function* measured() {
      events.length = 0;
      const value = yield* effect;
      const locked = events.indexOf(REGISTER_LOCK);
      return {
        cost: {
          ownerCalls: countOwnerCalls(events),
          ownerCallsUnderLock: locked === -1 ? 0 : countOwnerCalls(events.slice(locked)),
          registerLocks: events.filter((event) => event === REGISTER_LOCK).length,
          ...invocationRecordingCost(events.filter((event) => !ownerCalls.has(event))),
        },
        value,
      };
    });
  const ensureBulk = (payload: BulkPayload, key: string) =>
    runtime
      .runAction({
        payload,
        principal,
        registration: ensureRetailCustomerProfilesBulkAction,
        savedReply: 'answer',
        transport: transport(key),
      })
      .pipe(Effect.provideContext(services));
  const ensureOne = ({ itemKey, payload }: BulkItem) =>
    runtime
      .runAction({
        payload,
        principal,
        registration: ensureRetailCustomerProfileAction,
        transport: transport(itemKey),
      })
      .pipe(Effect.provideContext(services));
  /** Everything the tenant's owner and Core keep of its customers. */
  const written = Effect.gen(function* written() {
    const [row] = yield* admin<{
      readonly accesses: number;
      readonly audits: number;
      readonly bindings: number;
      readonly events: number;
      readonly invocations: number;
      readonly outbox: number;
      readonly profiles: number;
      readonly receipts: number;
    }>`select
      (select count(*)::int from core.data_access_events where tenant_id = ${tenantId}::uuid) as accesses,
      (select count(*)::int from core.audit_events where tenant_id = ${tenantId}::uuid and event_type = 'action.executed') as audits,
      (select count(*)::int from commerce_customer_context.customer_profile_source_bindings where tenant_id = ${tenantId}::uuid) as bindings,
      (select count(*)::int from core.domain_events where tenant_id = ${tenantId}::uuid) as events,
      (select count(*)::int from core.action_invocations where tenant_id = ${tenantId}::uuid) as invocations,
      (select count(*)::int from core.outbox_messages where tenant_id = ${tenantId}::uuid) as outbox,
      (select count(*)::int from commerce_customer_context.customer_profiles where tenant_id = ${tenantId}::uuid) as profiles,
      (select count(distinct action_invocation_id)::int from commerce_customer_context.customer_profile_source_receipts
        where tenant_id = ${tenantId}::uuid) as receipts`;
    assert.isOk(row);
    return row;
  });
  return { ...fixture, customer, customers, ensureBulk, ensureOne, measure, written };
});

const outcomes = (reply: { readonly items: readonly { readonly outcome: string }[] }) =>
  reply.items.map(({ outcome }) => outcome);

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Bulk source Profiles',
  (suite) => {
    suite.effect('sixteen customers cost one call and end as sixteen single calls end', () =>
      Effect.gen(function* sixteenCustomers() {
        const { customers, ensureBulk, ensureOne, measure, written } = yield* makeSuite(true);
        const singles = yield* measure(Effect.forEach(customers(0, 16).items, ensureOne, { concurrency: 1 }));
        const afterSingles = yield* written;
        const payload = customers(16, 16);
        const bulk = yield* measure(ensureBulk(payload, 'ensure-16'));
        const afterBulk = yield* written;

        expect(bulk.value.items.map(({ itemKey }) => itemKey)).toEqual(payload.items.map(({ itemKey }) => itemKey));
        expect(bulk.value.items.every((item) => item.outcome === 'COMPLETED' && item.result.state === 'ACTIVE')).toBe(
          true,
        );
        expect(singles.value.map(({ outcome }) => outcome)).toEqual(
          Array.from({ length: 16 }, () => 'PROFILE_CREATED'),
        );
        // The same rows, events, messages and access evidence per customer; one invocation and one audit record per call.
        expect(afterBulk).toEqual({
          ...Object.fromEntries(Object.entries(afterSingles).map(([key, count]) => [key, count * 2])),
          audits: afterSingles.audits + 1,
          invocations: afterSingles.invocations + 1,
        });
        // The statements include Core's bookkeeping, which a bulk call pays once, and the database's time of every item.
        // Each call records its invocation in one statement, and none looks its key up in another.
        // Each call locks the fences of its tenant and its company, and each lock resolves its scope in the same statement.
        expect({ bulk: bulk.cost, singles: singles.cost }).toEqual({
          bulk: {
            invocationLookups: 0,
            invocationRecordings: 1,
            otherStatements: 68,
            ownerCalls: 2,
            ownerCallsUnderLock: 0,
            registerLocks: 1,
          },
          singles: {
            invocationLookups: 0,
            invocationRecordings: 16,
            otherStatements: 336,
            ownerCalls: 32,
            ownerCallsUnderLock: 0,
            registerLocks: 0,
          },
        });
      }),
    );

    suite.effect('a refused and an unanswered item leave the others applied, and a resent call writes nothing', () =>
      Effect.gen(function* oneRefused() {
        const { customer, customers, ensureBulk, measure, scriptOwners, written } = yield* makeSuite(true);
        const payload = customers(0, 16);
        scriptOwners({ party: (recordId) => recordId !== 'bulk-9', privacy: (recordId) => recordId !== 'bulk-5' });
        const ensured = yield* measure(ensureBulk(payload, 'refused'));
        expect(ensured.value.items[5]).toMatchObject({
          outcome: 'REFUSED',
          refusal: { code: 'PRIVACY_DENIED', retryable: false },
        });
        expect(outcomes(ensured.value)[9]).toBe('UNAVAILABLE');
        expect(outcomes(ensured.value).filter((outcome) => outcome === 'COMPLETED')).toHaveLength(14);
        // Party's set answers for everybody or nobody, so the unanswered person made it answer for each alone.
        expect(ensured.cost).toMatchObject({ ownerCalls: 18, ownerCallsUnderLock: 0 });
        const after = yield* written;
        expect(after).toMatchObject({ audits: 1, events: 14, invocations: 1, outbox: 14, profiles: 14, receipts: 14 });

        // The reply was lost: the same call answers the same, whatever the owners say now.
        scriptOwners({});
        expect(yield* ensureBulk(payload, 'refused')).toEqual(ensured.value);
        expect(yield* written).toEqual(after);

        // Under another key every kept customer is known by its effect; only the two left out are created now.
        const again = yield* ensureBulk(payload, 'refused-other-key');
        expect(outcomes(again)).toEqual(Array.from({ length: 16 }, () => 'COMPLETED'));
        expect(again.items[0]).toMatchObject({ result: { sourceEffect: { replayed: true } } });
        expect(yield* written).toMatchObject({ events: 16, outbox: 16, profiles: 16, receipts: 16 });

        // A single customer, its earlier source revision and an item without a source each settle for themselves.
        const { partySourceReference: _party, source: _source, ...ordinary } = customer(40).payload;
        const mixed = yield* ensureBulk(
          {
            items: [
              customer(41),
              {
                ...customer(0),
                itemKey: 'stale-order',
                payload: {
                  ...customer(0).payload,
                  source: {
                    ...profileRegister,
                    effectId: 'stale-order',
                    occurrenceId: 'bulk-0-0',
                    order: 1,
                    recordId: 'bulk-0',
                    revision: 'r0',
                  },
                },
              },
              { itemKey: 'ordinary', payload: ordinary },
            ],
          },
          'mixed',
        );
        expect(mixed.items).toMatchObject([
          { outcome: 'COMPLETED', result: { outcome: 'PROFILE_CREATED' } },
          { outcome: 'REFUSED', refusal: { code: 'SOURCE_CONFLICT' } },
          { outcome: 'REFUSED', refusal: { code: 'SOURCE_AUTHORITY_DENIED' } },
        ]);
      }),
    );

    suite.effect('an existing Profile Privacy refuses is rolled back alone, under a standing decision per item', () =>
      Effect.gen(function* standingDecisions() {
        const { admin, customers, ensureBulk, measure, scriptOwners, tenantId, written } = yield* makeSuite(false);
        expect(outcomes(yield* ensureBulk(customers(0, 3), 'first'))).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED']);
        const created = yield* written;
        // Three questions before the transaction are allowed; then the second existing Profile is refused inside it.
        let asked = 0;
        scriptOwners({
          privacy: () => {
            asked += 1;
            return asked !== 5;
          },
        });
        const revised = yield* measure(ensureBulk(customers(0, 3, 2), 'second'));
        expect(outcomes(revised.value)).toEqual(['COMPLETED', 'REFUSED', 'COMPLETED']);
        // One Party set, three standing decisions before the lock and one question per existing Profile under it.
        expect(revised.cost).toMatchObject({ ownerCalls: 7, ownerCallsUnderLock: 3, registerLocks: 1 });
        expect(yield* written).toMatchObject({
          events: created.events,
          profiles: created.profiles,
          receipts: created.receipts + 2,
        });
        expect(
          yield* admin`select record_id, source_order from commerce_customer_context.customer_profile_source_bindings
          where tenant_id = ${tenantId}::uuid order by record_id`,
        ).toEqual([
          { record_id: 'bulk-0', source_order: 2 },
          { record_id: 'bulk-1', source_order: 1 },
          { record_id: 'bulk-2', source_order: 2 },
        ]);
      }),
    );

    suite.effect('a call that settled no item commits nothing, and its own key may be sent again', () =>
      Effect.gen(function* nothingSettled() {
        const { customers, ensureBulk, scriptOwners, written } = yield* makeSuite(true);
        scriptOwners({ party: () => false });
        const failed = yield* ensureBulk(customers(0, 2), 'nothing').pipe(Effect.flip);
        expect(Predicate.isTagged(failed, 'EnsureRetailCustomerProfileRejected') && failed.retryable).toBe(true);
        expect(yield* written).toMatchObject({ events: 0, outbox: 0, profiles: 0 });
        scriptOwners({});
        expect(outcomes(yield* ensureBulk(customers(0, 2), 'nothing'))).toEqual(['COMPLETED', 'COMPLETED']);
        expect(yield* written).toMatchObject({ events: 2, outbox: 2, profiles: 2 });
      }),
    );
  },
);
