import { NodeCrypto } from '@effect/platform-node';
import { Layer, Effect, Predicate } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { invocationRecordingCost } from '../../../../packages/core-runtime/tests/support/invocation-recording-cost.ts';
import type { CreateCounterpartyPurchasingProfilesBulkPayloadSchema } from '../../shared/actions/create-counterparty-purchasing-profiles-bulk.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { createCounterpartyPurchasingProfileAction } from '../../src/actions/create-counterparty-purchasing-profile.action.ts';
import { createCounterpartyPurchasingProfilesBulkAction } from '../../src/actions/create-counterparty-purchasing-profiles-bulk.action.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import {
  makeSourceProfileActionRuntime,
  OWNER_CALLS,
  profileRegister,
} from '../support/source-profile-action-runtime.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const instant = '2020-01-01T00:00:00.000Z';
const REGISTER_LOCK = 'select pg_advisory_xact_lock(hashtextextended($1::text, 0))';
type BulkPayload = typeof CreateCounterpartyPurchasingProfilesBulkPayloadSchema.Encoded;
type BulkItem = BulkPayload['items'][number];

const ownerCalls: ReadonlySet<string> = new Set(OWNER_CALLS);
const countOwnerCalls = (events: readonly string[]) => events.filter((event) => ownerCalls.has(event)).length;
const transport = (idempotencyKey: string) => ({ correlationId: `bulk-${idempotencyKey}`, idempotencyKey });
const outcomes = (reply: { readonly items: readonly { readonly outcome: string }[] }) =>
  reply.items.map(({ outcome }) => outcome);

const makeSuite = Effect.fn('BulkSourceCounterparty.suite')(function* makeSuite() {
  const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, [
    'party-registry',
    'privacy',
  ]);
  const fixture = yield* makeSourceProfileActionRuntime(snapshot, true);
  const { admin, events, legalEntityId, principal, runtime, services, tenantId } = fixture;
  const company = (index: number): BulkItem => {
    const recordId = `company-${index}`;
    const effect = `effect-${recordId}`;
    return {
      itemKey: effect,
      payload: {
        effectiveAt: instant,
        partySourceReference: {
          occurrenceId: `${recordId}-a`,
          recordId,
          source: { issuer: 'party', namespace: 'party', recordType: 'organization', routeRef: 'party' },
        },
        source: {
          ...profileRegister,
          effectId: effect,
          occurrenceId: `${recordId}-1`,
          order: 1,
          recordId,
          revision: 'r1',
        },
        subject: {
          counterpartyRef: {
            moduleId: 'party.registry',
            resourceId: `counterparty-${index}`,
            resourceType: 'party.registry.counterparty',
            tenantId,
          },
          kind: 'COUNTERPARTY',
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
  const companies = (from: number, count: number): BulkPayload => ({
    items: Array.from({ length: count }, (_, index) => company(from + index)),
  });
  const measure = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    Effect.gen(function* measured() {
      events.length = 0;
      const value = yield* effect;
      return {
        cost: {
          ownerCalls: countOwnerCalls(events),
          registerLocks: events.filter((event) => event === REGISTER_LOCK).length,
          ...invocationRecordingCost(events.filter((event) => !ownerCalls.has(event))),
        },
        value,
      };
    });
  const createBulk = (payload: BulkPayload, key: string) =>
    runtime
      .runAction({
        payload,
        principal,
        registration: createCounterpartyPurchasingProfilesBulkAction,
        savedReply: 'answer',
        transport: transport(key),
      })
      .pipe(Effect.provideContext(services));
  const createOne = ({ itemKey, payload }: BulkItem) =>
    runtime
      .runAction({
        payload,
        principal,
        registration: createCounterpartyPurchasingProfileAction,
        transport: transport(itemKey),
      })
      .pipe(Effect.provideContext(services));
  /** Everything the tenant's owner and Core keep of its companies. */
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
  return { ...fixture, companies, company, createBulk, createOne, measure, written };
});

it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })(
  'Bulk source Counterparty Profiles',
  (suite) => {
    suite.effect('sixteen companies cost one call and end as sixteen single calls end', () =>
      Effect.gen(function* sixteenCompanies() {
        const { companies, createBulk, createOne, measure, written } = yield* makeSuite();
        const singles = yield* measure(Effect.forEach(companies(0, 16).items, createOne, { concurrency: 1 }));
        const afterSingles = yield* written;
        const payload = companies(16, 16);
        const bulk = yield* measure(createBulk(payload, 'create-16'));

        expect(bulk.value.items.map(({ itemKey }) => itemKey)).toEqual(payload.items.map(({ itemKey }) => itemKey));
        expect(bulk.value.items.every((item) => item.outcome === 'COMPLETED' && item.result.state === 'ACTIVE')).toBe(
          true,
        );
        expect(singles.value.map(({ outcome }) => outcome)).toEqual(
          Array.from({ length: 16 }, () => 'PROFILE_CREATED'),
        );
        // The same rows, events, messages and access evidence per company; one invocation and one audit record per call.
        expect(yield* written).toEqual({
          ...Object.fromEntries(Object.entries(afterSingles).map(([key, count]) => [key, count * 2])),
          audits: afterSingles.audits + 1,
          invocations: afterSingles.invocations + 1,
        });
        // One Party set, one Privacy set, and Privacy's decision about each new Profile, which has no id before it exists.
        // Every item is dated by the database once; source-sync dates each Privacy decision too, a bulk call once for all.
        // Each call records its invocation in one statement, and none looks its key up in another.
        // Each call locks the fences of its tenant and its company, and each lock resolves its scope in the same statement.
        expect({ bulk: bulk.cost, singles: singles.cost }).toEqual({
          bulk: {
            invocationLookups: 0,
            invocationRecordings: 1,
            otherStatements: 69,
            ownerCalls: 18,
            registerLocks: 1,
          },
          singles: {
            invocationLookups: 0,
            invocationRecordings: 16,
            otherStatements: 352,
            ownerCalls: 64,
            registerLocks: 0,
          },
        });
      }),
    );

    suite.effect('a refused item leaves the others applied, and a resent call writes nothing', () =>
      Effect.gen(function* oneRefused() {
        const { companies, company, createBulk, scriptOwners, written } = yield* makeSuite();
        yield* createBulk({ items: [company(3)] }, 'before');
        const payload: BulkPayload = {
          items: companies(0, 16).items.map((item, index) =>
            index === 3 && item.payload.source !== undefined
              ? {
                  itemKey: 'other-effect',
                  payload: {
                    ...item.payload,
                    source: { ...item.payload.source, effectId: 'other-effect', revision: 'r2' },
                  },
                }
              : item,
          ),
        };
        const created = yield* createBulk(payload, 'refused');
        expect(created.items[3]).toMatchObject({
          outcome: 'REFUSED',
          refusal: { code: 'SOURCE_CONFLICT', retryable: false },
        });
        expect(outcomes(created).filter((outcome) => outcome === 'COMPLETED')).toHaveLength(15);
        const after = yield* written;
        expect(after).toMatchObject({ events: 16, invocations: 2, outbox: 16, profiles: 16, receipts: 16 });

        // The reply was lost: the same call answers the same, whatever the owners say now.
        scriptOwners({ party: () => false, privacy: () => false });
        expect(yield* createBulk(payload, 'refused')).toEqual(created);
        expect(yield* written).toEqual(after);
      }),
    );

    suite.effect('an unanswered item is sent again in another call, which knows the items already applied', () =>
      Effect.gen(function* unanswered() {
        const { companies, createBulk, scriptOwners, written } = yield* makeSuite();
        const payload = companies(0, 4);
        scriptOwners({
          party: (recordId) => recordId !== 'company-1',
          privacy: (recordId) => recordId !== 'company-2',
        });
        const first = yield* createBulk(payload, 'first');
        expect(outcomes(first)).toEqual(['COMPLETED', 'UNAVAILABLE', 'UNAVAILABLE', 'COMPLETED']);
        expect(yield* written).toMatchObject({ events: 2, outbox: 2, profiles: 2, receipts: 2 });

        scriptOwners({});
        const second = yield* createBulk(payload, 'second');
        expect(outcomes(second)).toEqual(Array.from({ length: 4 }, () => 'COMPLETED'));
        expect(second.items[0]).toMatchObject({ result: { sourceEffect: { replayed: true } } });
        expect(yield* written).toMatchObject({ events: 4, outbox: 4, profiles: 4, receipts: 4 });
      }),
    );

    suite.effect('a call that settled no item commits nothing, and an item without its source is refused', () =>
      Effect.gen(function* nothingSettled() {
        const { companies, company, createBulk, scriptOwners, written } = yield* makeSuite();
        scriptOwners({ party: () => false });
        const failed = yield* createBulk(companies(0, 2), 'nothing').pipe(Effect.flip);
        expect(Predicate.isTagged(failed, 'CreateCounterpartyPurchasingProfileRejected') && failed.retryable).toBe(
          true,
        );
        expect(yield* written).toMatchObject({ events: 0, outbox: 0, profiles: 0 });
        scriptOwners({});
        expect(outcomes(yield* createBulk(companies(0, 2), 'nothing'))).toEqual(['COMPLETED', 'COMPLETED']);

        const { partySourceReference: _party, source: _source, ...ordinary } = company(9).payload;
        const mixed = yield* createBulk({ items: [company(8), { itemKey: 'ordinary', payload: ordinary }] }, 'mixed');
        expect(mixed.items).toMatchObject([
          { outcome: 'COMPLETED', result: { outcome: 'PROFILE_CREATED' } },
          { outcome: 'REFUSED', refusal: { code: 'SOURCE_AUTHORITY_DENIED' } },
        ]);
      }),
    );
  },
);
