import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
import { StaffPreviewAuthorizeRequestSchema } from '@app/commerce-search-contracts/domain/preview';
import { NodeCrypto } from '@effect/platform-node';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
  guestStorefrontDiscoveryContextOperation,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  ReadPermissionDenied,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import type { OperationalScope, VerifiedGatewayActor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  coreSearchStructuredProfileFingerprint,
  CoreSearchStructuredStore,
} from '@app/core-runtime/search/structured/contracts';
import type { TransactionAborted } from '@app/core-runtime/sdk';
import { declaredCall } from '@app/core-runtime/sdk';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { EffectCache } from 'drizzle-orm/cache/core/cache-effect';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import type { EffectPgQueryEffectHKT } from 'drizzle-orm/effect-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PreparedQueryConfig } from 'drizzle-orm/pg-core';
import { PgEffectPreparedQuery, PgEffectSession } from 'drizzle-orm/pg-core/effect';
import { Context, ConfigProvider, DateTime, Effect, Layer, Logger, Option, Ref, Result, Schema } from 'effect';
import type { Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import {
  CommerceSearchCapabilities,
  CommerceSearchCapabilitiesLive,
  commerceSearchCapabilitiesLayer,
  commerceSearchCapabilityStates,
} from '../../src/capabilities/registry.ts';
import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { MerchandisingSectionSchema } from '../../shared/configuration/merchandising.ts';
import { OptionsSectionSchema, SearchOptionsSchema } from '../../src/configuration/policy/schema.ts';
import { discoveryProjectionUnit } from '../../src/projection/run/registration.ts';
import { GroupUnitIdSchema } from '../../src/projection/groups/units.ts';
import { LexiconSectionSchema } from '../../shared/configuration/lexicon.ts';
import {
  EffectiveConfigurationCache,
  EffectiveConfigurationCacheLive,
  readEffectiveConfiguration,
} from '../../src/query/configuration.ts';
import type { EffectiveSearchConfiguration, QueryConfigurationReads } from '../../src/query/configuration.ts';
import { establishDiscoveryContext, withDiscoveryContext } from '../../src/query/context.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { runGuestPreview } from '../../api/preview-live.ts';
import { previewKeysLayer } from '../../api/preview-keys.ts';
import { issuePreviewAuthorization } from '../../src/query/preview-authorization.ts';
import { decodeFullSearch } from '../../src/query/request.ts';
import {
  corePageUnavailable,
  decodeServingEntry,
  laneAtRevisions,
  makeSliceDirectory,
  makeStorefrontFenceReads,
  readBoundLane,
  readServingLane,
} from '../../src/query/slice-directory.ts';
import type { DiscoveryGroupPointers, SliceDirectory } from '../../src/query/slice-directory.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { makeGroupHitChecks } from '../../src/query/group-hit-checks.ts';
import { pageChoiceOf, TEST_STOREFRONT_REGISTRATION } from '../support/group-page-fakes.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const sellerId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const principalId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const edgePrincipalId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const storefrontAppId = 'kitchen-shop';
const edgeApp = 'commerce-storefront-api';
const subjectFields = {
  authBindingId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  authContextRef: 'unit:kitchen-shop',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  legalEntityId: sellerId,
  principalId,
  tenantId,
  trustedStorefrontId: storefrontAppId,
} as const;
const edgeActor = { appId: edgeApp, buildMarker: 'search-test', principalId: edgePrincipalId };
const relayed = (fields: OperationalScope, actor?: VerifiedGatewayActor) =>
  trustVerifiedGatewayPrincipalContext(fields, 'a'.repeat(64), undefined, actor);
/** The storefront edge, signed as the immediate actor, relaying its distinct managed storefront client. */
const scope = relayed(subjectFields, edgeActor);
const calls = {
  guest: declaredCall(guestStorefrontDiscoveryContextOperation, 'commerce.search.requirement.guest-discovery-context'),
};
const digest = `v1:${'a'.repeat(64)}`;
const guestAt = (now: DateTime.Utc) =>
  Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema, { onExcessProperty: 'error' })({
    channel: 'B2C',
    evaluatedAt: DateTime.formatIso(now),
    guestEvidence: {
      evidenceRef: {
        moduleId: guestDiscoveryOwner,
        resourceId: digest,
        resourceType: guestDiscoveryEvidenceType,
        tenantId,
      },
      ownerModuleId: guestDiscoveryOwner,
    },
    languageTag: 'cs',
    marketId: 'online-cz',
    sellingLegalEntityId: sellerId,
    storefrontAppId,
    subject: { kind: 'GUEST', subjectRef: digest },
    tenantId,
  });
const laneAt = (now: DateTime.Utc) => ({
  analyzerIdentity: 'cs-text-v1',
  attributeRoleBindings: {},
  catalogBasis: {},
  classificationBasis: 'classifications-v1',
  coreActiveRevision: 9_007_199_254_740_993n,
  coreInvalidationRevision: 0n,
  coverageDigest: digest,
  coverageSetId: '11111111-1111-4111-8111-111111111111',
  laneId: '22222222-2222-4222-8222-222222222222',
  policyEpoch: '1',
  profileFingerprint: digest,
  reclaimFailedAttempts: 0,
  reclaimFailure: null,
  reclaimRetryAt: null,
  reclamation: null,
  releaseDeadline: null,
  sealRevision: 1n,
  sliceBasisKey: digest,
  sliceId: '33333333-3333-4333-8333-333333333333',
  state: 'SERVING',
  successor: null,
  tenantId,
  validFrom: DateTime.toDateUtc(now),
  validUntil: DateTime.toDateUtc(DateTime.add(now, { minutes: 1 })),
});
const unexpectedLookup = () => Effect.die('Blank query must not load a slice');
const testNow = Effect.andThen(TestClock.setTime(1_800_000_000_000), DateTime.now);
const activeSlice = 'ACTIVE';
const readyEntry = (now: DateTime.Utc, configurationGeneration = 1) => ({
  configurationGeneration,
  lane: laneAt(now),
  marketId: 'online-cz',
  sliceState: activeSlice,
});
const AdmissionSchema = Schema.Literals(['admitted', 'denied', 'revoked', 'unavailable']);
type Admission = typeof AdmissionSchema.Type;
const ownerValue = (admission: Admission, guest: ReturnType<typeof guestAt>) => {
  if (admission === 'revoked') {
    return { outcome: 'DENIED' } as const;
  }
  return admission === 'unavailable'
    ? ({ outcome: 'UNAVAILABLE', retryable: true } as const)
    : ({ context: guest, outcome: 'ADMITTED' } as const);
};
const fixture = (
  now: DateTime.Utc,
  lookup: SliceDirectory['lookup'],
  admission: Admission = 'admitted',
  callerScope: OperationalScope = scope,
  guest = guestAt(now),
) => {
  const standIn = makeExecutionStandIn(calls, {
    answers: {
      guest: () =>
        Effect.succeed(
          admission === 'denied'
            ? { _tag: 'Forbidden', reason: admission }
            : { _tag: 'Ok', value: ownerValue(admission, guest) },
        ),
    },
    operationAt: now,
    services: () => ({ directory: { lookup } }),
  });
  return {
    context: { call: standIn.call, scope: callerScope, transaction: standIn.transaction },
    steps: standIn.steps,
  };
};

const runRequest = (
  query: string,
  cursor: string | undefined,
  context: ReturnType<typeof fixture>['context'],
  requestedMarketId?: Parameters<typeof establishDiscoveryContext>[2],
) =>
  withDiscoveryContext(
    'cs',
    context,
    () =>
      query.trim().length === 0 && cursor === undefined
        ? { kind: 'empty', result: 'empty_query' }
        : { kind: 'read', run: (discovery) => Effect.succeed(discovery.lane.laneId) },
    requestedMarketId,
  );

const captureDiagnostics = (messages: string[]) =>
  new Set([
    Logger.make(({ message }) => {
      messages.push(...(Array.isArray(message) ? message : [message]).filter(Schema.is(Schema.String)));
    }),
  ]);
const diagnostic = (stage: string) => `storefront-read-failure ${scope.correlationId} ${stage}`;
const expectRetryableUnavailable = (
  failure: InstanceType<typeof QueryUnavailable> | ReadPermissionDenied | TransactionAborted,
) => {
  expect(Schema.is(QueryUnavailable)(failure)).toBe(true);
  expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
};
const rule = (id: string) => ({
  amount: 10,
  id,
  kind: 'BOOST',
  priority: 0,
  revision: '1',
  selector: {
    kind: 'PRODUCT',
    ref: {
      moduleId: 'commerce.catalog',
      resourceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
  },
});

const empty = { layers: [], schemaVersion: 1 } as const;
const brandEnabled = (config: Effect.Success<ReturnType<typeof readEffectiveConfiguration>>) =>
  config.options.fields.find(({ key }) => key.kind === 'BRAND_NAME')?.enabled;
const withCapabilities = Effect.provideServiceEffect(
  CommerceSearchCapabilities,
  Layer.build(CommerceSearchCapabilitiesLive).pipe(Effect.map(Context.get(CommerceSearchCapabilities))),
);
const withEmptyCache = Effect.provideServiceEffect(
  EffectiveConfigurationCache,
  Ref.make<ReadonlyMap<string, EffectiveSearchConfiguration>>(new Map()),
);

/** A Drizzle database whose session records every statement and answers no rows. */
const recordingDatabase = Effect.fnUntraced(function* recordingDatabase(
  statements: ReturnType<PgDialect['sqlToQuery']>[],
) {
  const dialect = new PgDialect();
  const cache = yield* EffectCache.make;
  const logger = yield* EffectLogger.make;
  class RecordingSession extends PgEffectSession<EffectPgQueryEffectHKT> {
    readonly statements = statements;
    prepareQuery = <T extends PreparedQueryConfig>(query: ReturnType<PgDialect['sqlToQuery']>) =>
      new PgEffectPreparedQuery<T, EffectPgQueryEffectHKT>(
        () =>
          Effect.sync(() => {
            this.statements.push(query);
            return [];
          }),
        query,
        undefined,
        'arrays',
        logger,
        cache,
        undefined,
        undefined,
      );
    transaction = () => Effect.die(`${this.constructor.name} must not open another transaction`);
  }
  return new EffectPgDatabase(dialect, new RecordingSession(dialect), {});
});

describe('guest discovery context', () => {
  it.effect('reports only a known Core page failure stage and keeps the refusal retryable', () =>
    Effect.gen(function* pageFailures() {
      for (const [kind, stage] of [
        ['PageDecode', 'CorePageDecode'],
        ['PageDatabase', 'CorePageDatabase'],
        ['private detail', 'CorePageUnavailable'],
      ] as const) {
        const messages: string[] = [];
        const failure = yield* corePageUnavailable(
          scope,
          new CoreSearchProjectionUnavailable({
            cause: { detail: 'private detail', kind },
            code: 'core_search_projection_unavailable',
            reason: 'private detail',
          }),
        ).pipe(Effect.flip, Effect.provideService(Logger.CurrentLoggers, captureDiagnostics(messages)));
        expectRetryableUnavailable(failure);
        expect(messages).toEqual([diagnostic(stage)]);
        expect(JSON.stringify(failure)).not.toContain('private detail');
      }
    }),
  );

  it.effect('admits before blank handling and never opens a directory transaction for an admitted blank', () =>
    Effect.gen(function* checkBlank() {
      const now = yield* testNow;
      const denied = fixture(now, unexpectedLookup, 'denied');
      const accepted = fixture(now, unexpectedLookup);
      expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(runRequest(' ', undefined, denied.context)))).toBe(
        true,
      );
      expect(yield* runRequest(' ', undefined, accepted.context)).toBe('empty_query');
      expect(denied.steps.map(({ kind }) => kind)).toEqual(['call']);
      expect(accepted.steps).toEqual([
        { input: { channel: 'B2C', languageTag: 'cs', storefrontAppId, tenantId }, kind: 'call', name: 'guest' },
      ]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('admits only the signed edge actor relaying a seller-scoped managed storefront client', () =>
    Effect.gen(function* checkEdgeRelay() {
      const now = yield* testNow;
      const lookup = () => Effect.succeed(Option.some(readyEntry(now)));
      const genuine = fixture(now, lookup);
      expect(yield* runRequest('table', undefined, genuine.context)).toBe(laneAt(now).laneId);
      expect(genuine.steps[0]?.kind).toBe('call');
      const { legalEntityId: _seller, ...withoutSeller } = subjectFields;
      const { trustedStorefrontId: _storefront, ...withoutStorefront } = subjectFields;
      const rejected = [
        relayed(subjectFields),
        relayed(subjectFields, { ...edgeActor, appId: 'commerce-search' }),
        relayed({ ...subjectFields, authMethod: 'session' }, edgeActor),
        relayed({ ...subjectFields, authenticationNamespaceId: 'unit.other-namespace' }, edgeActor),
        relayed(withoutSeller, edgeActor),
        relayed(withoutStorefront, edgeActor),
        { ...subjectFields },
      ];
      yield* Effect.forEach(
        rejected.flatMap(
          (callerScope) =>
            [
              [callerScope, ' ', undefined],
              [callerScope, 'table', 'opaque-cursor'],
            ] as const,
        ),
        ([callerScope, query, cursor]) =>
          Effect.gen(function* checkRejected() {
            const { context, steps } = fixture(now, unexpectedLookup, 'admitted', callerScope);
            expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(runRequest(query, cursor, context)))).toBe(true);
            expect(steps).toEqual([]);
          }),
        { concurrency: 1, discard: true },
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('stops blank and continuation requests on an owner refusal such as a revoked binding', () =>
    Effect.gen(function* checkRevoked() {
      const now = yield* testNow;
      const requests = [
        [' ', undefined],
        ['table', 'opaque-cursor'],
      ] as const;
      yield* Effect.forEach(
        requests,
        ([query, cursor]) =>
          Effect.gen(function* checkRefusal() {
            const { context, steps } = fixture(now, unexpectedLookup, 'revoked');
            expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(runRequest(query, cursor, context)))).toBe(true);
            expect(steps.map(({ kind }) => kind)).toEqual(['call']);
          }),
        { concurrency: 1, discard: true },
      );
    }),
  );

  it.effect('requires material evidence when the edge signs a storefront registration', () =>
    Effect.gen(function* missingRegistration() {
      const registered = relayed({ ...subjectFields, trustedStorefrontResourceId: principalId }, edgeActor);
      const { context, steps } = fixture(yield* testNow, unexpectedLookup, 'admitted', registered);
      const messages: string[] = [];
      const failure = yield* runRequest(' ', undefined, context).pipe(
        Effect.flip,
        Effect.provideService(Logger.CurrentLoggers, captureDiagnostics(messages)),
      );
      expectRetryableUnavailable(failure);
      expect(messages).toEqual([diagnostic('GuestScopeMismatch')]);
      expect(steps.map(({ kind }) => kind)).toEqual(['call']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('proceeds only on an admission for the signed tenant, seller, storefront and requested locale', () =>
    Effect.gen(function* checkAdmittedTuple() {
      const now = yield* testNow;
      const genuine = guestAt(now);
      const answers = [
        { ...genuine, tenantId: edgePrincipalId },
        { ...genuine, sellingLegalEntityId: edgePrincipalId },
        { ...genuine, storefrontAppId: 'another-shop' },
        { ...genuine, languageTag: 'en' },
      ];
      yield* Effect.forEach(
        answers,
        (answer) =>
          Effect.gen(function* checkAnswer() {
            const { context, steps } = fixture(now, unexpectedLookup, 'admitted', scope, answer);
            const messages: string[] = [];
            const failure = yield* runRequest(' ', undefined, context).pipe(
              Effect.flip,
              Effect.provideService(Logger.CurrentLoggers, captureDiagnostics(messages)),
            );
            expectRetryableUnavailable(failure);
            expect(messages).toEqual([diagnostic('GuestScopeMismatch')]);
            expect(steps.map(({ kind }) => kind)).toEqual(['call']);
          }),
        { concurrency: 1, discard: true },
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('forwards an explicit market and admits only the matching answer', () =>
    Effect.gen(function* checkExplicitMarket() {
      const now = yield* testNow;
      const requestedMarketId = guestAt(now).marketId;
      const accepted = fixture(now, () => Effect.succeed(Option.some(readyEntry(now))));
      const discovery = yield* establishDiscoveryContext('cs', accepted.context, requestedMarketId);
      expect(discovery.lane).toMatchObject({
        coreActiveRevision: '9007199254740993',
        coreInvalidationRevision: '0',
      });
      expect(accepted.steps[0]).toEqual({
        input: { channel: 'B2C', languageTag: 'cs', marketId: requestedMarketId, storefrontAppId, tenantId },
        kind: 'call',
        name: 'guest',
      });

      const mismatched = fixture(now, unexpectedLookup);
      const messages: string[] = [];
      const failure = yield* runRequest(' ', undefined, mismatched.context, 'another-market').pipe(
        Effect.flip,
        Effect.provideService(Logger.CurrentLoggers, captureDiagnostics(messages)),
      );
      expectRetryableUnavailable(failure);
      expect(messages).toEqual([diagnostic('GuestScopeMismatch')]);
      expect(mismatched.steps.map(({ kind }) => kind)).toEqual(['call']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('admits before a continuation and looks up its exact owner tuple, not cursor scope', () =>
    Effect.gen(function* checkContinuation() {
      const now = yield* testNow;
      const lookup: SliceDirectory['lookup'] = (guest) =>
        Effect.sync(() => {
          expect(guest).toEqual(guestAt(now));
          return Option.some(readyEntry(now));
        });
      const accepted = fixture(now, lookup);
      expect(yield* runRequest('table', 'opaque-cursor', accepted.context)).toBe(laneAt(now).laneId);
      expect(accepted.steps[0]?.kind).toBe('call');
      expect(accepted.steps.some(({ kind }) => kind !== 'call')).toBe(true);
      const denied = fixture(now, lookup, 'denied');
      expect(
        Schema.is(ReadPermissionDenied)(yield* Effect.flip(runRequest('table', 'opaque-cursor', denied.context))),
      ).toBe(true);
      expect(denied.steps.map(({ kind }) => kind)).toEqual(['call']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('admits a Guest context evaluated on a clock ahead of Search until its exclusive boundary', () =>
    Effect.gen(function* checkOwnerClock() {
      const now = yield* testNow;
      const ahead = DateTime.add(now, { minutes: 5 });
      const guestAhead = (boundary: DateTime.Utc) =>
        Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema, { onExcessProperty: 'error' })({
          ...Schema.encodeSync(GuestStorefrontDiscoveryContextSchema)(guestAt(ahead)),
          nextApplicabilityBoundary: DateTime.formatIso(boundary),
        });
      const admitted = fixture(
        now,
        unexpectedLookup,
        'admitted',
        scope,
        guestAhead(DateTime.add(now, { minutes: 10 })),
      );
      expect(yield* runRequest(' ', undefined, admitted.context)).toBe('empty_query');
      const atBoundary = fixture(now, unexpectedLookup, 'admitted', scope, guestAhead(now));
      const messages: string[] = [];
      const failure = yield* runRequest(' ', undefined, atBoundary.context).pipe(
        Effect.flip,
        Effect.provideService(Logger.CurrentLoggers, captureDiagnostics(messages)),
      );
      expectRetryableUnavailable(failure);
      expect(messages).toEqual([diagnostic('GuestNotCurrent')]);
      expect(atBoundary.steps.map(({ kind }) => kind)).toEqual(['call']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('translates unavailable admission once and does not open a directory transaction', () =>
    Effect.gen(function* checkUnavailableAdmission() {
      const now = yield* testNow;
      const { context, steps } = fixture(now, unexpectedLookup, 'unavailable');
      const messages: string[] = [];
      const failure = yield* establishDiscoveryContext('cs', context).pipe(
        Effect.flip,
        Effect.provideService(Logger.CurrentLoggers, captureDiagnostics(messages)),
      );
      expectRetryableUnavailable(failure);
      expect(messages).toEqual([diagnostic('GuestUnavailable')]);
      expect(steps.map(({ kind }) => kind)).toEqual(['call']);
    }),
  );

  it.effect('reads the serving lane, live Core generation and five owner functions in one storefront fence', () =>
    Effect.gen(function* checkFenceStatement() {
      const guest = guestAt(yield* testNow);
      const statements: ReturnType<PgDialect['sqlToQuery']>[] = [];
      const db = yield* recordingDatabase(statements);
      const fence = makeStorefrontFenceReads({ scope, select: db.select.bind(db) });
      const { laneId } = laneAt(guest.evaluatedAt);
      const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
      const basis = { activeRevision: '9007199254740993', invalidationRevision: '0', scopeId: '23' };
      const observed = yield* fence.observe(
        guest,
        laneId,
        { productIds: [principalId], sourceEpoch: '7' },
        { basis, unit },
      );
      expect(Option.isNone(observed.entry)).toBe(true);
      expect(statements).toHaveLength(1);
      const sql = statements[0]?.sql ?? '';
      for (const owner of [
        '"catalog"."guest_search_fence_v2"($1::bigint, $2::uuid[])',
        '"assortment"."decision_set_generation"()',
        '"storefront_registry"."registry_generation"()::text',
        '"commerce_market_catalog"."completeness_generation"()::text',
        '"commerce_customer_context"."guest_admission_generation"()::text',
      ]) {
        expect(sql).toContain(owner);
      }
      expect(sql).toContain('from (select 1) as fence_instant left join "commerce_search"."discovery_slices"');
      expect(statements[0]?.params.slice(0, 2)).toEqual(['7', [principalId]]);
      expect(sql).toContain('from "core"."search_projection_rebuilds"');
      expect(sql).toContain('join "core"."search_structured_scopes"');
      expect(statements[0]?.params).toEqual(
        expect.arrayContaining([laneId, basis.scopeId, basis.activeRevision, basis.invalidationRevision]),
      );
      // Staging a successor alone does not displace a Guest page from the active generation.
      expect(sql).not.toContain('"staging_json"');
      yield* fence.generations();
      expect(statements).toHaveLength(2);
      expect(statements[1]?.sql).not.toContain('commerce_search');
    }),
  );

  it.effect('reads the admitted tuple, serving lane, and tenant generation in one statement', () =>
    Effect.gen(function* checkDirectoryStatement() {
      const guest = guestAt(yield* testNow);
      const statements: ReturnType<PgDialect['sqlToQuery']>[] = [];
      const db = yield* recordingDatabase(statements);
      const directory = makeSliceDirectory({ scope, select: db.select.bind(db) });
      expect(yield* directory.lookup(guest)).toEqual(Option.none());
      expect(statements).toHaveLength(1);
      const [statement] = statements;
      const schema = '"commerce_search"';
      const slice = `${schema}."discovery_slices"`;
      const lane = `${schema}."slice_lanes"`;
      const head = `${schema}."configuration_heads"`;
      const groups = `${schema}."discovery_group_units"`;
      const predicates = [
        'tenant_id',
        'selling_legal_entity_id',
        'storefront_app_id',
        'market_id',
        'channel',
        'language_tag',
      ];
      const where = predicates.map((column, index) => `(${slice}."${column}" = $${index + 5})`).join(' and ');
      expect(statement?.sql).toContain(`where (${where} and `);
      // A Guest key resolves only the Guest slice of the tuple, never a company's slice.
      expect(statement?.sql).toContain(
        `(((${slice}."subject_class" = $11) and ((${slice}."counterparty_id" is null)))))`,
      );
      const tupleParams = [
        guest.tenantId,
        guest.sellingLegalEntityId,
        guest.storefrontAppId,
        guest.marketId,
        guest.channel,
        guest.languageTag,
        guest.subject.kind,
      ];
      expect(statement?.params).toEqual(['RETIRED', 'SERVING', 'SERVING', 'CONTENT', ...tupleParams, 2]);
      expect(statement?.sql).toContain(
        `left join ${lane} on ((${lane}."tenant_id" = ${slice}."tenant_id") and (${lane}."slice_id" = ${slice}."slice_id") and (${lane}."lane_id" = ${slice}."serving_lane_id") and (${slice}."state" <> $1))`,
      );
      expect(statement?.sql).toContain(
        `left join ${groups} "category_unit" on (("category_unit"."tenant_id" = ${slice}."tenant_id") and ("category_unit"."unit_id" = ${slice}."category_unit_id") and ("category_unit"."state" = $2))`,
      );
      expect(statement?.sql).toContain(
        `left join ${groups} "content_unit" on (("content_unit"."tenant_id" = ${slice}."tenant_id") and ("content_unit"."unit_id" = ${slice}."content_unit_id") and ("content_unit"."state" = $3) and ("content_unit"."group_kind" = $4) and ("content_unit"."selling_legal_entity_id" = ${slice}."selling_legal_entity_id") and ("content_unit"."storefront_app_id" = ${slice}."storefront_app_id") and ("content_unit"."language_tag" = ${slice}."language_tag") and ("content_unit"."channel" = ${slice}."channel") and ("content_unit"."storefront_application_id"::text = lower(${slice}."planned_from"->>'storefrontApplicationId')))`,
      );
      expect(statement?.sql).toContain(`left join ${head} on ${head}."tenant_id" = ${slice}."tenant_id"`);
      expect(statement?.sql).toContain(`coalesce(${head}."active_generation", 0)`);
      const { laneId } = laneAt(guest.evaluatedAt);
      expectRetryableUnavailable(
        yield* Effect.flip(readBoundLane(guest, directory, scope, guest.evaluatedAt, laneId, 'VERIFIED')),
      );
      expectRetryableUnavailable(
        yield* Effect.flip(readBoundLane(guest, directory, scope, guest.evaluatedAt, laneId, 'SERVING')),
      );
      expect(statements[1]?.sql).toContain(`(${lane}."slice_id" = ${slice}."slice_id") and (${lane}."lane_id" = $1)`);
      expect(statements[1]?.sql).not.toContain(`${slice}."serving_lane_id"`);
      expect(statements[2]?.sql).toContain(
        `(${lane}."lane_id" = $1) and (${lane}."lane_id" = ${slice}."serving_lane_id")`,
      );
      expect(statements[1]?.params).toEqual([laneId, 'RETIRED', 'SERVING', 'SERVING', 'CONTENT', ...tupleParams, 2]);
      expect(statements[2]?.params).toEqual(statements[1]?.params);
      yield* directory.lookup({ ...guest, tenantId: principalId }, { expectedState: 'VERIFIED', laneId });
      yield* directory.lookup({ ...guest, sellingLegalEntityId: principalId }, { expectedState: 'VERIFIED', laneId });
      expect(statements).toHaveLength(3);
      // Without a named market only the one live slice of the storefront, channel and language identifies a lane.
      const { channel, languageTag, sellingLegalEntityId, storefrontAppId: storefront, tenantId: tenant } = guest;
      yield* directory.lookup({
        channel,
        languageTag,
        sellingLegalEntityId,
        storefrontAppId: storefront,
        tenantId: tenant,
      });
      expect(statements[3]?.sql).toContain(`(${slice}."storefront_app_id" = $7) and (${slice}."state" <> $8)`);
      expect(statements[3]?.params).toEqual([
        'RETIRED',
        'SERVING',
        'SERVING',
        'CONTENT',
        tenant,
        sellingLegalEntityId,
        storefront,
        'RETIRED',
        channel,
        languageTag,
        guest.subject.kind,
        2,
      ]);
      // A company key resolves exactly that company's slice on the B2B tuple, never the Guest slice.
      const company = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
      yield* directory.lookup({ ...guest, channel: 'B2B', counterpartyId: company.toUpperCase() });
      expect(statements[4]?.sql).toContain(
        `(((${slice}."subject_class" = $11) and (${slice}."counterparty_id" = $12))))`,
      );
      expect(statements[4]?.params).toEqual([
        'RETIRED',
        'SERVING',
        'SERVING',
        'CONTENT',
        ...tupleParams.slice(0, 4),
        'B2B',
        guest.languageTag,
        'COUNTERPARTY',
        company,
        2,
      ]);
    }),
  );

  // D26 step 8 reads the serving group pointers in the lane's own statement; the fence statements name none.
  it.effect('reads the group pointers with the lane in the directory statement only', () =>
    Effect.gen(function* checkGroupPointersRead() {
      const guest = guestAt(yield* testNow);
      const statements: ReturnType<PgDialect['sqlToQuery']>[] = [];
      const db = yield* recordingDatabase(statements);
      const reads = { scope, select: db.select.bind(db) };
      yield* makeSliceDirectory(reads).lookup(guest);
      const fence = makeStorefrontFenceReads(reads);
      const { laneId } = laneAt(guest.evaluatedAt);
      const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
      const basis = { activeRevision: '9007199254740993', invalidationRevision: '0', scopeId: '23' };
      yield* fence.observe(guest, laneId, { productIds: [principalId], sourceEpoch: '7' }, { basis, unit });
      yield* fence.generations();
      expect(statements).toHaveLength(3);
      const groupNames = ['discovery_group_units', 'category_unit_id', 'content_unit_id'];
      for (const groupName of groupNames) {
        expect(statements[0]?.sql).toContain(groupName);
      }
      for (const { sql } of statements.slice(1)) {
        for (const groupName of groupNames) {
          expect(sql).not.toContain(groupName);
        }
      }
    }),
  );

  it.effect('checks presented group hits with both owners and the unit rows in one statement', () =>
    Effect.gen(function* checkGroupHitStatement() {
      const statements: ReturnType<PgDialect['sqlToQuery']>[] = [];
      const db = yield* recordingDatabase(statements);
      const checks = makeGroupHitChecks({ scope, select: db.select.bind(db) });
      const a = '55555555-5555-4555-8555-555555555555';
      const v = '66666666-6666-4666-8666-666666666666';
      const r = '77777777-7777-4777-8777-777777777777';
      const u1 = '88888888-8888-4888-8888-888888888888';
      const u2 = '99999999-9999-4999-8999-999999999999';
      const observed = yield* checks.observe({
        categories: { ids: [a], labelRevisions: [2], unitId: u1 },
        content: {
          pageChoice: pageChoiceOf(TEST_STOREFRONT_REGISTRATION),
          publicationScopes: ['STOREFRONT'],
          revisionIds: [r],
          storefrontAppId: 'shop-test',
          unitId: u2,
          useKeys: ['care'],
          variantIds: [v],
        },
        languageTag: 'cs',
      });
      expect(observed).toEqual({ categories: null, categoryUnit: null, content: null, contentUnit: null });
      expect(statements).toHaveLength(1);
      const sql = statements[0]?.sql ?? '';
      for (const owner of [
        '"catalog"."public_category_hits"(',
        '"content"."published_page_hits"(',
        '"commerce_search"."discovery_group_units"',
      ]) {
        expect(sql).toContain(owner);
      }
      // Content confirms each page at its own target, for the asking storefront's channel and registration.
      expect(statements[0]?.params).toEqual(
        expect.arrayContaining([
          'cs',
          [a],
          [2],
          ['STOREFRONT'],
          ['care'],
          u1,
          u2,
          'shop-test',
          'B2C',
          TEST_STOREFRONT_REGISTRATION,
        ]),
      );
      yield* checks.observe({ categories: { ids: [a], labelRevisions: [2], unitId: u1 }, languageTag: 'cs' });
      expect(statements).toHaveLength(2);
      expect(statements[1]?.sql).not.toContain('published_page_hits');
      expect(statements[1]?.sql).toContain('null::jsonb');
    }),
  );

  it.effect('decodeServingEntry passes the serving group units through', () =>
    Effect.gen(function* checkGroupUnitsPassThrough() {
      const now = yield* testNow;
      const options = yield* Schema.decodeUnknownEffect(SearchOptionsSchema)(discoveryDefaultsV1.options);
      const profile = yield* discoveryStructuredProfile({
        analyzer: { kind: 'none' },
        group: 'CATEGORIES',
        language: 'cs',
        metrics: [],
        options,
      });
      const groupUnits: DiscoveryGroupPointers = {
        CATEGORIES: {
          pageChoice: Option.none(),
          profile,
          profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
          unitId: yield* Schema.decodeUnknownEffect(GroupUnitIdSchema)('7c000000-0000-4000-8000-000000000001'),
        },
      };
      const decoded = decodeServingEntry(
        Option.some({ ...readyEntry(now), groupUnits }),
        guestAt(now),
        now,
        (lane) => lane,
      );
      expect(Result.getOrThrow(decoded).groupUnits).toEqual(groupUnits);
    }),
  );

  it.effect('fails closed without a current serving lane and diagnoses the exact reason', () =>
    Effect.gen(function* checkInvalidLanes() {
      const now = yield* testNow;
      const ready = readyEntry(now);
      const { lane } = ready;
      const notServing = 'LaneNotServing';
      const expired = 'LaneExpired';
      const missingDeadline = { ...lane };
      Reflect.deleteProperty(missingDeadline, 'releaseDeadline');
      const entries = [
        [Option.none(), 'SliceMissing'],
        [Option.some({ ...ready, lane: null, sliceState: 'BUILDING' }), notServing],
        [Option.some({ ...ready, lane: { ...lane, state: 'VERIFIED' } }), notServing],
        [Option.some({ ...ready, sliceState: 'RETIRED' }), notServing],
        [Option.some({ ...ready, lane: { ...lane, coreActiveRevision: null } }), notServing],
        [Option.some({ ...ready, lane: { ...lane, coreInvalidationRevision: null } }), notServing],
        [Option.some({ ...ready, lane: { ...lane, state: 'RETIRED' } }), notServing],
        [Option.some({ ...ready, lane: missingDeadline }), notServing],
        [Option.some({ ...ready, lane: { ...lane, validUntil: new Date(Number.NaN) } }), notServing],
        [Option.some({ ...ready, lane: { ...lane, releaseDeadline: new Date(Number.NaN) } }), notServing],
        [
          Option.some({
            ...ready,
            lane: { ...lane, validFrom: DateTime.toDateUtc(DateTime.add(now, { seconds: 1 })) },
          }),
          expired,
        ],
        [Option.some({ ...ready, lane: { ...lane, validUntil: DateTime.toDateUtc(now) } }), expired],
        [
          Option.some({
            ...ready,
            lane: { ...lane, validUntil: DateTime.toDateUtc(DateTime.subtract(now, { seconds: 1 })) },
          }),
          expired,
        ],
      ] as const;
      yield* Effect.forEach(
        entries,
        ([entry, stage]) =>
          Effect.gen(function* checkEntry() {
            const { context } = fixture(now, () => Effect.succeed(entry));
            const messages: string[] = [];
            const failure = yield* establishDiscoveryContext('cs', context).pipe(
              Effect.flip,
              Effect.provideService(Logger.CurrentLoggers, captureDiagnostics(messages)),
            );
            expectRetryableUnavailable(failure);
            expect(messages).toEqual([diagnostic(stage)]);
          }),
        { concurrency: 1, discard: true },
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('reads only the exact bound lane and keeps the seal end separate from the local deadline', () =>
    Effect.gen(function* checkBoundLane() {
      const now = yield* testNow;
      const guest = guestAt(now);
      const ready = readyEntry(now);
      const { laneId } = ready.lane;
      const deadline = DateTime.add(now, { seconds: 2 });
      const sealEnd = DateTime.add(now, { minutes: 1 });
      const verified = {
        ...ready,
        lane: { ...ready.lane, releaseDeadline: DateTime.toDateUtc(deadline), state: 'VERIFIED' },
      };
      const directory: SliceDirectory = { lookup: () => Effect.succeed(Option.some(verified)) };
      const result = yield* readBoundLane(guest, directory, scope, now, laneId, 'VERIFIED');
      expect(result.lane.validFrom).toEqual(now);
      expect(result.lane.validUntil).toEqual(sealEnd);
      expect(result.lane.releaseDeadline).toEqual(deadline);
      expectRetryableUnavailable(
        yield* Effect.flip(readBoundLane(guest, directory, scope, deadline, laneId, 'VERIFIED')),
      );
      expectRetryableUnavailable(yield* Effect.flip(readBoundLane(guest, directory, scope, now, laneId, 'SERVING')));
      expectRetryableUnavailable(yield* Effect.flip(readBoundLane(guest, directory, scope, now, sellerId, 'VERIFIED')));
      expectRetryableUnavailable(yield* Effect.flip(readServingLane(guest, directory, scope, now)));
      const serving: SliceDirectory = { lookup: () => Effect.succeed(Option.some(ready)) };
      const noDeadline = yield* readServingLane(guest, serving, scope, DateTime.subtract(sealEnd, { milliseconds: 1 }));
      expect(noDeadline.lane.releaseDeadline).toBeNull();
      expectRetryableUnavailable(yield* Effect.flip(readServingLane(guest, serving, scope, sealEnd)));
    }),
  );

  it.effect('serves the staged successor only while Core already holds its generation and revisions', () =>
    Effect.gen(function* checkSuccessor() {
      const now = yield* testNow;
      const guest = guestAt(now);
      const ready = readyEntry(now);
      const sealEnd = DateTime.add(now, { minutes: 2 });
      const successor = {
        analyzerIdentity: 'cs-text-v1',
        catalogBasis: { staged: true },
        classificationBasis: 'classifications-v2',
        coreActiveRevision: '9007199254740994',
        coreInvalidationRevision: '1',
        coverageDigest: `v1:${'b'.repeat(64)}`,
        coverageSetId: '44444444-4444-4444-8444-444444444444',
        generationKey: 'generation-2',
        policyEpoch: '2',
        releaseDeadline: null,
        sealRevision: '2',
        sliceBasisKey: digest,
        validFrom: DateTime.formatIso(now),
        validUntil: DateTime.formatIso(sealEnd),
      };
      const generation = {
        activeGenerationKey: successor.generationKey,
        activeRevision: successor.coreActiveRevision,
        coverageVerified: true,
        coveredInvalidationRevision: successor.coreInvalidationRevision,
        invalidationRevision: successor.coreInvalidationRevision,
        latestProjectionVersion: '1',
        rebuildVersion: '1',
      };
      let publicationReads = 0;
      const counted = {
        ...successor,
        get catalogBasis() {
          publicationReads += 1;
          return successor.catalogBasis;
        },
      };
      const staged = { ...ready.lane, successor: counted };
      const inert = { ...staged, sealRevision: 2n };
      expect(
        laneAtRevisions(staged, { activeRevision: String(staged.coreActiveRevision), invalidationRevision: '0' }),
      ).toBe(staged);
      expect(laneAtRevisions(inert, generation)).toBe(inert);
      expect(publicationReads).toBe(0);
      expect(laneAtRevisions(staged, generation)).toMatchObject({ sealRevision: 2n });
      expect(publicationReads).toBeGreaterThan(0);
      expect(laneAtRevisions(staged, { ...generation, invalidationRevision: '2' })).toBe(staged);
      const invalid = { ...staged, successor: { ...successor, validFrom: 'invalid' } };
      expect(laneAtRevisions(invalid, generation)).toBe(invalid);
      const read = (
        lane: { readonly sealRevision?: bigint; readonly successor: typeof successor },
        core: typeof generation,
      ) =>
        readServingLane(
          guest,
          { lookup: () => Effect.succeed(Option.some({ ...ready, lane: { ...ready.lane, ...lane } })) },
          scope,
          now,
        ).pipe(
          Effect.provideService(
            CoreSearchProjectionStore,
            CoreSearchProjectionStore.of({
              ...makeInMemoryCoreSearchProjectionStore([]),
              readGeneration: () => Effect.succeed(core),
            }),
          ),
          Effect.map((discovery) => discovery.lane),
        );
      // Core committed the successor's generation but the seal has not landed yet: the successor is served.
      const between = yield* read({ successor }, generation);
      expect(between).toMatchObject({
        catalogBasis: successor.catalogBasis,
        classificationBasis: successor.classificationBasis,
        coreActiveRevision: successor.coreActiveRevision,
        coreInvalidationRevision: successor.coreInvalidationRevision,
        coverageDigest: successor.coverageDigest,
        coverageSetId: successor.coverageSetId,
        policyEpoch: successor.policyEpoch,
        sealRevision: 2n,
        validUntil: sealEnd,
      });
      // Before the Core commit, for another generation or revision, and once the seal landed, the seal stands.
      const sealed = { coverageSetId: ready.lane.coverageSetId, policyEpoch: ready.lane.policyEpoch };
      const before = { ...generation, activeRevision: '9007199254740993', invalidationRevision: '0' };
      expect(yield* read({ successor }, before)).toMatchObject({ ...sealed, sealRevision: 1n });
      expect(yield* read({ successor }, { ...generation, activeGenerationKey: 'generation-1' })).toMatchObject(sealed);
      expect(yield* read({ successor }, { ...generation, invalidationRevision: '2' })).toMatchObject(sealed);
      expect(yield* read({ sealRevision: 2n, successor }, generation)).toMatchObject({ ...sealed, sealRevision: 2n });
    }),
  );

  it.effect('applies Tenant and shop B merchandising to B but never shop A rules', () =>
    Effect.gen(function* scopedRules() {
      const now = yield* testNow;
      const { context } = fixture(now, () => Effect.succeed(Option.some(readyEntry(now))));
      const discovery = yield* establishDiscoveryContext('cs', context);
      const merchandising = yield* Schema.decodeUnknownEffect(MerchandisingSectionSchema)({
        layers: [
          { kind: 'TENANT', rules: [rule('tenant')] },
          { kind: 'STOREFRONT', rules: [rule('only-a')], storefrontAppId: 'shop-a' },
          { kind: 'STOREFRONT', rules: [rule('only-b')], storefrontAppId: 'shop-b' },
        ],
        schemaVersion: 1,
      });
      const repository: QueryConfigurationReads = {
        loadActive: () => Effect.succeed(Option.some({ generation: 1, revisionId: 'revision-1' })),
        loadHead: () => Effect.succeed({ activeGeneration: 1, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadRetirements: () => Effect.succeed([]),
        loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadSections: () => Effect.succeed({ lexicon: empty, merchandising, options: empty }),
      };
      const config = yield* readEffectiveConfiguration(
        { ...discovery, guest: { ...discovery.guest, storefrontAppId: 'shop-b' } },
        repository,
        scope,
      );
      expect(config.merchandising.rules.map(({ id }) => id).toSorted()).toEqual(['only-b', 'tenant']);
    }).pipe(withCapabilities, withEmptyCache, withStandInDatabaseClock),
  );

  it.effect('caches successful resolution by tenant generation, storefront, locale and capabilities revision', () =>
    Effect.gen(function* checkCache() {
      const now = yield* testNow;
      const { context } = fixture(now, () => Effect.succeed(Option.some(readyEntry(now))));
      const discovery = yield* establishDiscoveryContext('cs', context);
      const capabilities = yield* CommerceSearchCapabilities;
      const options = yield* Schema.decodeUnknownEffect(OptionsSectionSchema, { onExcessProperty: 'error' })({
        layers: [
          { kind: 'STOREFRONT_LOCALE', languageTag: 'cs', options: { wordPrefixEnabled: false }, storefrontAppId },
        ],
        schemaVersion: 1,
      });
      let generation = 1;
      let sectionLoads = 0;
      const repository: QueryConfigurationReads = {
        loadActive: () => Effect.sync(() => Option.some({ generation, revisionId: `revision-${generation}` })),
        loadHead: () =>
          Effect.sync(() => ({ activeGeneration: generation, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION })),
        loadRetirements: () => Effect.succeed([]),
        loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadSections: () =>
          Effect.sync(() => {
            sectionLoads += 1;
            return { lexicon: empty, merchandising: empty, options };
          }),
      };
      const read = (input = discovery) => readEffectiveConfiguration(input, repository, scope);
      const original = yield* read();
      expect(original.options.wordPrefixEnabled).toBe(false);
      expect(yield* read()).toBe(original);
      expect(sectionLoads).toBe(1);
      const otherLocale = yield* read({ ...discovery, guest: { ...discovery.guest, languageTag: 'en' } });
      expect(otherLocale.scope.languageTag).toBe('en');
      const otherStorefront = yield* read({
        ...discovery,
        guest: { ...discovery.guest, storefrontAppId: 'another-shop' },
      });
      expect(otherStorefront.scope.storefrontAppId).toBe('another-shop');
      const otherCapabilities = yield* read().pipe(
        Effect.provideService(CommerceSearchCapabilities, { ...capabilities, revision: 'new-capability-revision' }),
      );
      expect(otherCapabilities.capabilitiesRevision).toBe('new-capability-revision');
      generation += 1;
      expectRetryableUnavailable(yield* Effect.flip(read()));
      expect(sectionLoads).toBe(4);
      const entry = readyEntry(now, generation);
      const laneId = '44444444-4444-4444-8444-444444444444';
      const fresh = fixture(now, () => Effect.succeed(Option.some({ ...entry, lane: { ...entry.lane, laneId } })));
      const nextDiscovery = yield* establishDiscoveryContext('cs', fresh.context);
      expect(nextDiscovery.lane.laneId).toBe(laneId);
      const next = yield* read(nextDiscovery);
      expect(next.generation).toBe(2);
      expect(next.revisionId).toBe('revision-2');
      expect(yield* read(nextDiscovery)).toBe(next);
      expectRetryableUnavailable(yield* Effect.flip(read()));
      expect(sectionLoads).toBe(5);
    }).pipe(withCapabilities, withEmptyCache, withStandInDatabaseClock),
  );

  it.effect('answers the next query under an activation that retires a synonym or switches a field off', () =>
    Effect.gen(function* nextActivation() {
      const now = yield* testNow;
      const { context } = fixture(now, () => Effect.succeed(Option.some(readyEntry(now))));
      const discovery = yield* establishDiscoveryContext('cs', context);
      const television = {
        from: 'TV',
        kind: 'ONE_WAY',
        languageTag: 'cs',
        revision: '1',
        ruleId: 'television',
        to: ['televizor'],
      } as const;
      const added = { changes: [{ kind: 'ADD', rule: television }], kind: 'TENANT' } as const;
      const sections = {
        1: { lexicon: [added], options: [] },
        // The activation retires the synonym in its defining layer and switches the Brand field off.
        2: {
          lexicon: [{ ...added, changes: [{ kind: 'RETIRE', ruleId: television.ruleId }, ...added.changes] }],
          options: [{ kind: 'TENANT', options: { fields: [{ enabled: false, key: { kind: 'BRAND_NAME' } }] } }],
        },
      } as const;
      let generation: 1 | 2 = 1;
      const repository: QueryConfigurationReads = {
        loadActive: () => Effect.sync(() => Option.some({ generation, revisionId: `revision-${generation}` })),
        loadHead: () =>
          Effect.sync(() => ({ activeGeneration: generation, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION })),
        // The retirement ledger holds the rule from the activation that retired it on.
        loadRetirements: () => Effect.sync(() => (generation === 2 ? [{ ruleId: television.ruleId }] : [])),
        loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadSections: () =>
          Effect.gen(function* loadSections() {
            return {
              lexicon: yield* Schema.decodeUnknownEffect(LexiconSectionSchema)({
                layers: sections[generation].lexicon,
                schemaVersion: 1,
              }).pipe(Effect.orDie),
              merchandising: empty,
              options: yield* Schema.decodeUnknownEffect(OptionsSectionSchema)({
                layers: sections[generation].options,
                schemaVersion: 1,
              }).pipe(Effect.orDie),
            };
          }),
      };
      const before = yield* readEffectiveConfiguration(discovery, repository, scope);
      expect(before.lexicon.map(({ ruleId }) => ruleId)).toEqual([television.ruleId]);
      expect(brandEnabled(before)).toBe(true);

      generation = 2;
      // A read admitted under the earlier activation never answers with its cached configuration.
      expectRetryableUnavailable(yield* Effect.flip(readEffectiveConfiguration(discovery, repository, scope)));
      const next = fixture(now, () => Effect.succeed(Option.some(readyEntry(now, 2))));
      const after = yield* readEffectiveConfiguration(
        yield* establishDiscoveryContext('cs', next.context),
        repository,
        scope,
      );
      expect(after.generation).toBe(2);
      expect(after.lexicon).toEqual([]);
      expect(brandEnabled(after)).toBe(false);
    }).pipe(withCapabilities, withEmptyCache, withStandInDatabaseClock),
  );

  it.effect('reloads the policy after a material variant or price policy activation instead of the cached one', () => {
    const policies = [
      {
        expected: { priceAvailabilityPolicy: 'MATCHING_SELECTIONS', variantPolicy: 'BROAD_PRODUCT' },
      },
      {
        expected: { priceAvailabilityPolicy: 'PRODUCT_LEVEL', variantPolicy: 'STRICT_COMPATIBILITY' },
      },
    ] as const;
    return Effect.forEach(
      policies,
      ({ expected }) =>
        Effect.gen(function* policyActivation() {
          const now = yield* testNow;
          const { context } = fixture(now, () => Effect.succeed(Option.some(readyEntry(now))));
          const discovery = yield* establishDiscoveryContext('cs', context);
          let generation: 1 | 2 = 1;
          let sectionLoads = 0;
          const repository: QueryConfigurationReads = {
            loadActive: () => Effect.sync(() => Option.some({ generation, revisionId: `revision-${generation}` })),
            loadHead: () =>
              Effect.sync(() => ({ activeGeneration: generation, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION })),
            loadRetirements: () => Effect.succeed([]),
            loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
            loadSections: () =>
              Effect.gen(function* loadSections() {
                sectionLoads += 1;
                return {
                  lexicon: empty,
                  merchandising: empty,
                  options: yield* Schema.decodeUnknownEffect(OptionsSectionSchema)({
                    layers: [
                      {
                        kind: 'TENANT',
                        options:
                          generation === 1
                            ? { priceAvailabilityPolicy: 'MATCHING_SELECTIONS', variantPolicy: 'STRICT_COMPATIBILITY' }
                            : expected,
                      },
                    ],
                    schemaVersion: 1,
                  }).pipe(Effect.orDie),
                };
              }),
          };
          const before = yield* readEffectiveConfiguration(discovery, repository, scope);
          expect(before.options.priceAvailabilityPolicy).toBe('MATCHING_SELECTIONS');
          expect(before.options.variantPolicy).toBe('STRICT_COMPATIBILITY');
          expect(yield* readEffectiveConfiguration(discovery, repository, scope)).toBe(before);
          expect(sectionLoads).toBe(1);

          generation = 2;
          // A read admitted under the earlier policy activation never answers from the cached policy.
          expectRetryableUnavailable(yield* Effect.flip(readEffectiveConfiguration(discovery, repository, scope)));
          const next = fixture(now, () => Effect.succeed(Option.some(readyEntry(now, 2))));
          const after = yield* readEffectiveConfiguration(
            yield* establishDiscoveryContext('cs', next.context),
            repository,
            scope,
          );
          expect(after.generation).toBe(2);
          expect(after.options.priceAvailabilityPolicy).toBe(expected.priceAvailabilityPolicy);
          expect(after.options.variantPolicy).toBe(expected.variantPolicy);
          expect(sectionLoads).toBe(2);
        }).pipe(withCapabilities, withEmptyCache),
      { concurrency: 1, discard: true },
    ).pipe(withStandInDatabaseClock);
  });

  it.effect('materializes separate immutable revisions under the same head without poisoning the active cache', () =>
    Effect.gen(function* checkNamedConfiguration() {
      const now = yield* testNow;
      const { context } = fixture(now, () => Effect.succeed(Option.some(readyEntry(now))));
      const discovery = yield* establishDiscoveryContext('cs', context);
      const activeId = 'revision-active';
      const proposedId = 'revision-proposed';
      const currentVersion = 'test-defaults-newer';
      const defaults = {
        currentVersion,
        documents: new Map([
          [BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1],
          [currentVersion, { ...discoveryDefaultsV1, version: currentVersion }],
        ]),
      };
      const repository: QueryConfigurationReads = {
        loadActive: () => Effect.succeed(Option.some({ generation: 1, revisionId: activeId })),
        loadHead: () => Effect.succeed({ activeGeneration: 1, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
        loadRetirements: () => Effect.succeed([]),
        loadRevision: (id) =>
          Effect.succeed({ businessDefaultsVersion: id === activeId ? currentVersion : BUSINESS_DEFAULTS_VERSION }),
        loadSections: (id) =>
          Effect.succeed({
            lexicon: empty,
            merchandising: empty,
            options: Schema.decodeUnknownSync(OptionsSectionSchema)({
              layers: [{ kind: 'TENANT', options: { wordPrefixEnabled: id === activeId } }],
              schemaVersion: 1,
            }),
          }),
      };
      const named = (revisionId: string) =>
        readEffectiveConfiguration(discovery, repository, scope, defaults, { kind: 'revision', revisionId });
      const proposed = yield* named(proposedId);
      const active = yield* readEffectiveConfiguration(discovery, repository, scope, defaults);
      const namedActive = yield* named(activeId);
      expect(proposed).toMatchObject({
        businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION,
        generation: 1,
        revisionId: proposedId,
      });
      expect(proposed.options.wordPrefixEnabled).toBe(false);
      expect(active).toMatchObject({ businessDefaultsVersion: currentVersion, generation: 1, revisionId: activeId });
      expect(active.options.wordPrefixEnabled).toBe(true);
      expect(namedActive).toEqual(active);
      expect((yield* named(proposedId)).options.wordPrefixEnabled).toBe(false);
    }).pipe(withCapabilities, withEmptyCache, withStandInDatabaseClock),
  );

  it.effect('selects historical defaults by the active revision pin, and before activation by the head pin', () =>
    Effect.gen(function* checkDefaults() {
      const now = yield* testNow;
      const currentVersion = 'test-defaults-newer';
      const newer = {
        ...discoveryDefaultsV1,
        options: { ...discoveryDefaultsV1.options, wordPrefixEnabled: false },
        version: currentVersion,
      };
      const defaults = {
        currentVersion,
        documents: new Map([
          [BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1],
          [currentVersion, newer],
        ]),
      };
      // Each read is its own request, so no resolved configuration is shared between the Tenants it stands for.
      const read = (generation: number, businessDefaultsVersion: string, initialDefaultsVersion: string) =>
        Effect.gen(function* readGeneration() {
          const { context } = fixture(now, () => Effect.succeed(Option.some(readyEntry(now, generation))));
          const discovery = yield* establishDiscoveryContext('cs', context);
          const repository: QueryConfigurationReads = {
            loadActive: () => Effect.succeed(Option.some({ generation, revisionId: `revision-${generation}` })),
            loadHead: () => Effect.succeed({ activeGeneration: generation, initialDefaultsVersion }),
            loadRetirements: () => Effect.succeed([]),
            loadRevision: () => Effect.succeed({ businessDefaultsVersion }),
            loadSections: () => Effect.succeed({ lexicon: empty, merchandising: empty, options: empty }),
          };
          return yield* readEffectiveConfiguration(discovery, repository, scope, defaults);
        }).pipe(withEmptyCache);
      const historical = yield* read(1, BUSINESS_DEFAULTS_VERSION, currentVersion);
      expect(historical.options.wordPrefixEnabled).toBe(true);
      expect(historical.businessDefaultsVersion).toBe(BUSINESS_DEFAULTS_VERSION);
      expect(historical.provenance.get('wordPrefixEnabled')).toEqual({
        kind: 'ONTOS_DEFAULTS',
        version: BUSINESS_DEFAULTS_VERSION,
      });
      // A Tenant that never activated settings keeps the version its head was created on after a newer one ships.
      const existing = yield* read(0, currentVersion, BUSINESS_DEFAULTS_VERSION);
      expect(existing.options.wordPrefixEnabled).toBe(true);
      expect(existing.businessDefaultsVersion).toBe(BUSINESS_DEFAULTS_VERSION);
      expect(existing.provenance.get('wordPrefixEnabled')).toEqual({
        kind: 'ONTOS_DEFAULTS',
        version: BUSINESS_DEFAULTS_VERSION,
      });
      // A Tenant whose head was created on the newer version starts there.
      const fresh = yield* read(0, BUSINESS_DEFAULTS_VERSION, currentVersion);
      expect(fresh.options.wordPrefixEnabled).toBe(false);
      expect(fresh.businessDefaultsVersion).toBe(currentVersion);
      expectRetryableUnavailable(yield* Effect.flip(read(2, 'unsupported-defaults', BUSINESS_DEFAULTS_VERSION)));
      expectRetryableUnavailable(yield* Effect.flip(read(0, BUSINESS_DEFAULTS_VERSION, 'unsupported-defaults')));
    }).pipe(withCapabilities, withEmptyCache, withStandInDatabaseClock),
  );

  it.effect('applies the current serving safety invariant to an old defaults pin too', () =>
    Effect.gen(function* checkOldPinSafety() {
      const now = yield* testNow;
      const currentVersion = 'test-defaults-newer';
      const readWith = (options: typeof discoveryDefaultsV1) =>
        Effect.gen(function* readPinned() {
          const defaults = {
            currentVersion,
            documents: new Map([
              [BUSINESS_DEFAULTS_VERSION, options],
              [currentVersion, { ...discoveryDefaultsV1, version: currentVersion }],
            ]),
          };
          const { context } = fixture(now, () => Effect.succeed(Option.some(readyEntry(now))));
          const discovery = yield* establishDiscoveryContext('cs', context);
          const repository: QueryConfigurationReads = {
            loadActive: () => Effect.succeed(Option.some({ generation: 1, revisionId: 'revision-old-pin' })),
            loadHead: () => Effect.succeed({ activeGeneration: 1, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
            loadRetirements: () => Effect.succeed([]),
            loadRevision: () => Effect.succeed({ businessDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
            loadSections: () => Effect.succeed({ lexicon: empty, merchandising: empty, options: empty }),
          };
          return yield* readEffectiveConfiguration(discovery, repository, scope, defaults);
        });
      // This serving pipeline is lexical only, so an old pinned defaults document cannot turn semantic on.
      const unsafe = { ...discoveryDefaultsV1, options: { ...discoveryDefaultsV1.options, semanticEnabled: true } };
      expectRetryableUnavailable(yield* Effect.flip(readWith(unsafe)));
      // The same old pin with its ordinary options serves, so the refusal is the current safety invariant.
      const safe = yield* readWith(discoveryDefaultsV1);
      expect(safe.businessDefaultsVersion).toBe(BUSINESS_DEFAULTS_VERSION);
      expect(safe.options.semanticEnabled).toBe(false);
    }).pipe(withCapabilities, withEmptyCache, withStandInDatabaseClock),
  );
});

const unexpectedRead = () => Effect.die('Blank preview must not read configuration');
const unexpectedConfiguration: QueryConfigurationReads = {
  loadActive: unexpectedRead,
  loadHead: unexpectedRead,
  loadRetirements: unexpectedRead,
  loadRevision: unexpectedRead,
  loadSections: unexpectedRead,
};
const unexpectedCore = () => Effect.die('Blank preview must not query Core');

describe('guest configuration preview admission', () => {
  const previewLayer = commerceSearchCapabilitiesLayer({
    ...commerceSearchCapabilityStates,
    'preview.guest-test-scope': { adapterRevision: 'test-v1', kind: 'installed' },
  });
  /** The verified staff caller who asks for a preview; it is never admitted as the Guest. */
  const staffScope = relayed({ ...subjectFields, authMethod: 'session', principalId: edgePrincipalId });
  const runPreview = Effect.fnUntraced(function* runPreview(now: DateTime.Utc, authorizedScope: OperationalScope) {
    const standIn = makeExecutionStandIn(discoveryQueryCalls('commerce.search.api.storefront-product-search'), {
      answers: {
        guest: () => Effect.succeed({ _tag: 'Ok', value: { context: guestAt(now), outcome: 'ADMITTED' } }),
      },
      operationAt: now,
      services: () => ({
        configuration: unexpectedConfiguration,
        directory: { lookup: unexpectedLookup },
        readPreviewProfile: () => Effect.die('Blank preview must not read a slice profile'),
      }),
    });
    const intent = yield* decodeFullSearch({ languageTag: 'cs', query: ' ' });
    const request = yield* Schema.decodeUnknownEffect(StaffPreviewAuthorizeRequestSchema)({
      executionNonce: '33333333-3333-4333-8333-333333333333',
      intent,
      revisionId: principalId,
      storefrontAppId,
    });
    const receipt = yield* issuePreviewAuthorization(request, staffScope, false);
    const outcome = yield* runGuestPreview(request, receipt, { ...standIn, scope: authorizedScope }).pipe(
      Effect.provideContext(yield* Layer.build(Layer.merge(previewLayer, EffectiveConfigurationCacheLive))),
      Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore([])),
      Effect.provideService(
        DiscoveryReadStores,
        DiscoveryReadStores.of({
          forLane: () =>
            Effect.succeed(
              CoreSearchStructuredStore.of({
                queryPage: unexpectedCore,
                readFacetDictionary: unexpectedCore,
                retireGenerations: unexpectedCore,
              }),
            ),
        }),
      ),
      Effect.result,
    );
    return { outcome, steps: standIn.steps };
  });
  const previewRun = (now: DateTime.Utc, authorizedScope: OperationalScope) =>
    Effect.scopedWith(
      Effect.fnUntraced(function* withPreviewKeys(keyScope: Scope.Scope) {
        const previewServices = yield* Layer.buildWithScope(Layer.merge(NodeCrypto.layer, previewKeysLayer), keyScope);
        return yield* runPreview(now, authorizedScope).pipe(
          Effect.provideService(GatewayAssertionRedemptionService, { consume: () => Effect.void }),
          Effect.provideContext(previewServices),
        );
      }),
    ).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({
          COMMERCE_SEARCH_PREVIEW_KEYS: JSON.stringify([{ id: 'test', key: 'A'.repeat(43) }]),
        }),
      ),
    );

  it.effect('admits through the independently authorized Guest context, never the staff caller', () =>
    Effect.gen(function* checkPreviewGuest() {
      const now = yield* testNow;
      const genuine = yield* previewRun(now, scope);
      expect(genuine.outcome).toEqual(Result.succeed({ kind: 'empty_query' }));
      expect(genuine.steps).toEqual([
        { input: { channel: 'B2C', languageTag: 'cs', storefrontAppId, tenantId }, kind: 'call', name: 'guest' },
      ]);
      yield* Effect.forEach(
        [staffScope, relayed(subjectFields)],
        (authorizedScope) =>
          Effect.gen(function* checkRejectedPreview() {
            const rejected = yield* previewRun(now, authorizedScope);
            expect(
              Result.isFailure(rejected.outcome) && Schema.is(ReadPermissionDenied)(rejected.outcome.failure),
            ).toBe(true);
            expect(rejected.steps).toEqual([]);
          }),
        { concurrency: 1, discard: true },
      );
    }).pipe(withStandInDatabaseClock),
  );
});
