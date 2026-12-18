import { NodeCrypto } from '@effect/platform-node';
import { ListAccessConditionSchema } from '@app/core-runtime/access/decision/list-access';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { RecordKeySchema } from '@app/core-runtime/access/ids';
import { createActionCollector } from '@app/core-runtime/testing/actions';
import { Effect, Layer, Predicate, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ItemExplanationResponseContract,
  ListTargetsResponseContract,
  OperationOutcomeResponseContract,
  ProblemGroupsResponseContract,
  StatusSummaryResponseContract,
  TargetDetailResponseContract,
} from '../../../shared/diagnostic-contracts.ts';
import { WithdrawalIdSchema } from '../../../shared/lifecycle-identifiers.ts';
import {
  CreateTargetPayloadSchema,
  SetCategoryMappingPayloadSchema,
  SetOfferOverridePayloadSchema,
  UpdateConfigurationPayloadSchema,
} from '../../../shared/operator-contracts.ts';
import { deactivateFeedAction } from '../../../src/actions/deactivate-feed.action.ts';
import { ActivationEpochSchema, ConfigurationVersionSchema } from '../../../src/domain/identifiers.ts';
import {
  itemIdentityKey,
  ItemIdentitySchema,
  OfferSelectionSchema,
  selectionPartOfKey,
} from '../../../src/domain/items.ts';
import { CatalogCategoryConfirmationPortUnavailable } from '../../../src/operations/category-confirmation.ts';
import { refreshRequestedDomainEvents } from '../../../src/operations/refresh-request.ts';
import { invalidationIntakeOver } from '../../../src/refresh/invalidation.ts';
import type { BuildReport } from '../../../src/ports/output-builder.ts';
import { targetDiagnosticsService } from '../../../src/services/target-diagnostics.service.ts';
import { targetOperationsService } from '../../../src/services/target-operations.service.ts';
import { configurationOf } from '../../support/feed-world.fixture.ts';
import {
  artifactOf,
  builtOf,
  indexListing,
  makeLifecycleWorld,
  scopeFor,
  startedAttempt,
  textBytes,
} from '../../support/lifecycle-world.fixture.ts';
import type { LifecycleWorld } from '../../support/lifecycle-world.fixture.ts';
import {
  feedContextPayload,
  operatorOwners,
  sitemapContextPayload,
  testPublicKeyOf,
  testSelection,
} from '../../support/operator-owners.fixture.ts';
import { testOwnerPorts } from '../../support/owner-ports.fixture.ts';
import { homepage } from '../../support/sitemap-world.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';
import type { SeededTarget } from '../../support/schema-world.fixture.ts';

/*
 * The operator operations and diagnostic Reads through the service factories the registered Actions and Reads use, over
 * real Tenant transactions on PostgreSQL. Owners are test implementations, so this proves D27's own rules and never an
 * integrated owner. Who may call is Core's decision and is proven over the mounted HTTP path, not here.
 */

const MODULE_KEY = 'commerce.channel-publication';
const CALLER_PRINCIPAL = '00000000-0000-4000-8000-0000000000d6';
const S = '"channel_publication"';
const REQUEST_ID = '00000000-0000-4000-8000-0000000000aa';

const epochOf = (value: number) => ActivationEpochSchema.make(value);
const versionOf = (value: number) => ConfigurationVersionSchema.make(value);

type Operations = Effect.Success<ReturnType<typeof targetOperationsService>>;
type Reads = Effect.Success<ReturnType<typeof targetDiagnosticsService>>;

const refreshCollector = () =>
  createActionCollector(refreshRequestedDomainEvents, MODULE_KEY, deactivateFeedAction.descriptor.accessEvidencePolicy);

/** One Action transaction: the service the Action gets, and the collector that gathers what it announces. */
const act = <Value, Failure, Requirements>(
  world: LifecycleWorld,
  tenantId: string,
  operate: (
    operations: Operations,
    collector: ReturnType<typeof refreshCollector>,
  ) => Effect.Effect<Value, Failure, Requirements>,
) =>
  world.inTenant(tenantId, (transaction) =>
    Effect.gen(function* handle() {
      const operations = yield* targetOperationsService(transaction);
      const collector = refreshCollector();
      const result = yield* operate(operations, collector);
      return { announced: collector.snapshot().outboxMessages, result };
    }),
  );

// The filter Core resolves for a Tenant-wide permission: every row of the scope.
const TENANT_WIDE: ListAccessPredicate = { groups: [] };

const read = <Value, Failure, Requirements>(
  world: LifecycleWorld,
  tenantId: string,
  operate: (reads: Reads) => Effect.Effect<Value, Failure, Requirements>,
  listAccess: ListAccessPredicate = TENANT_WIDE,
) =>
  world.inTenant(tenantId, (transaction) =>
    scopeFor(tenantId).pipe(
      Effect.flatMap((scope) => targetDiagnosticsService(transaction, scope, undefined, listAccess)),
      Effect.flatMap(operate),
    ),
  );

const deactivate = (world: LifecycleWorld, tenantId: string, payload: Parameters<Operations['deactivateFeed']>[1]) =>
  world.inTenant(tenantId, (transaction) =>
    Effect.gen(function* handle() {
      const operations = yield* targetOperationsService(transaction);
      const collector = createActionCollector(
        deactivateFeedAction.descriptor.domainEvents,
        MODULE_KEY,
        deactivateFeedAction.descriptor.accessEvidencePolicy,
      );
      const result = yield* operations.deactivateFeed(collector, payload, CALLER_PRINCIPAL);
      return { announced: collector.snapshot().outboxMessages, result };
    }),
  );

const failureTag = <Value, Failure, Requirements>(program: Effect.Effect<Value, Failure, Requirements>) =>
  program.pipe(
    Effect.flip,
    Effect.map((failure) => (Predicate.hasProperty(failure, '_tag') ? String(failure._tag) : `not a tagged failure`)),
    Effect.orDie,
  );

const feedPayload = feedContextPayload.pipe(
  Effect.flatMap((payload) =>
    Schema.decodeUnknownEffect(CreateTargetPayloadSchema)({ ...payload, displayName: 'Heureka CZ' }),
  ),
);

const sitemapPayload = sitemapContextPayload.pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(CreateTargetPayloadSchema)),
);

const createTarget = (world: LifecycleWorld, tenantId: string, payload: typeof CreateTargetPayloadSchema.Type) =>
  act(world, tenantId, (operations, collector) =>
    operations.createTarget({ collector, payload, principalId: CALLER_PRINCIPAL }),
  );

const selection = Schema.decodeUnknownSync(OfferSelectionSchema)(testSelection);

const excluding =
  (world: LifecycleWorld, tenantId: string, targetId: Parameters<Operations['changeExclusion']>[1]['targetId']) =>
  (version: number, excluded: boolean) =>
    act(world, tenantId, (operations, collector) =>
      operations.changeExclusion(
        collector,
        { excluded, expectedConfigurationVersion: versionOf(version), selection, targetId },
        CALLER_PRINCIPAL,
      ),
    );

const registration = (account: string) => ({ accountKey: account, sourceKey: 'eshop-feed', targetCountry: 'CZ' });
const decodeRegistration = (account: string) =>
  Schema.decodeUnknownEffect(CreateTargetPayloadSchema.fields.registration.schema)(registration(account));

/* The settings of a feed, each sent as the wire payload its Action would decode. */
const setCategory = (world: LifecycleWorld, tenantId: string, input: Schema.Json) =>
  Schema.decodeUnknownEffect(SetCategoryMappingPayloadSchema)(input).pipe(
    Effect.flatMap((payload) =>
      act(world, tenantId, (operations, collector) =>
        operations.setCategoryMapping(collector, payload, CALLER_PRINCIPAL),
      ),
    ),
  );
const setOverride = (world: LifecycleWorld, tenantId: string, input: Schema.Json) =>
  Schema.decodeUnknownEffect(SetOfferOverridePayloadSchema)(input).pipe(
    Effect.flatMap((payload) =>
      act(world, tenantId, (operations, collector) =>
        operations.setOfferOverride(collector, payload, CALLER_PRINCIPAL),
      ),
    ),
  );
const configure = (world: LifecycleWorld, tenantId: string, input: Schema.Json) =>
  Schema.decodeUnknownEffect(UpdateConfigurationPayloadSchema)(input).pipe(
    Effect.flatMap((payload) =>
      act(world, tenantId, (operations, collector) =>
        operations.updateConfiguration(collector, payload, CALLER_PRINCIPAL),
      ),
    ),
  );

/** The created target as the schema world addresses one, so an attempt and a candidate can be written for it. */
const seededOf = (tenantId: string, targetId: string, output: SeededTarget['output']): SeededTarget => ({
  output,
  publicKey: testPublicKeyOf(tenantId, targetId),
  targetId,
  tenantId,
});

const stageFile = Effect.fnUntraced(function* stageFile(
  world: LifecycleWorld,
  target: SeededTarget,
  report?: BuildReport,
) {
  const attempt = yield* startedAttempt(world, target);
  const built = yield* builtOf([
    target.output === 'SITEMAP'
      ? yield* artifactOf('sitemap.xml', 'SITEMAP_INDEX', textBytes(indexListing([])))
      : yield* artifactOf('heureka.xml', 'FEED', textBytes('<SHOP></SHOP>')),
  ]);
  const outcome = report === undefined ? built : { ...built, report };
  const staged = yield* world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).staging.stage({
      attemptId: attempt.attemptId,
      contextVerified: true,
      fencingToken: attempt.fencingToken,
      outcome,
    }),
  );
  if (Predicate.isTagged(staged, 'NotStaged')) {
    return yield* Effect.die(`Expected a staged candidate, got ${staged.reason}`);
  }
  return staged.revisionId;
});

const issue = (world: LifecycleWorld, target: SeededTarget, revisionId: string) =>
  world.inTenant(target.tenantId, (transaction) => world.services(transaction).switching.issue({ revisionId }));

/** The homepage as the item of one language. */
const homepageIn = (language: string) =>
  Schema.decodeUnknownSync(ItemIdentitySchema)({ _tag: 'RouteItem', language, route: homepage });

const services = Layer.mergeAll(NodeCrypto.layer, operatorOwners);

it.layer(services, { excludeTestServices: true })('Channel Publication operator operations', (suite) => {
  suite.effect('a feed is created without intent, activated only with its registration, and withdrawn by name', () =>
    Effect.scoped(
      Effect.gen(function* verifyFeedLifecycle() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const payload = yield* feedPayload;
        const created = yield* createTarget(world, tenantId, payload);
        const { targetId } = created.result;
        expect(created.result).toMatchObject({ activationEpoch: 0, intentState: 'NEVER_ACTIVATED' });
        expect(created.announced).toEqual([]);
        expect(yield* failureTag(createTarget(world, tenantId, payload))).toBe('PublicationTargetAlreadyExists');

        const activate = (epoch: number) =>
          act(world, tenantId, (operations, collector) =>
            operations.activateFeed(
              collector,
              { expectedActivationEpoch: epochOf(epoch), output: 'HEUREKA', targetId },
              CALLER_PRINCIPAL,
            ),
          );
        expect(yield* failureTag(activate(0))).toBe('RegistrationNotHeld');
        const account = yield* uuid;
        const claimed = yield* act(world, tenantId, (operations, collector) =>
          decodeRegistration(account).pipe(
            Effect.flatMap((held) =>
              operations.updateConfiguration(
                collector,
                { expectedConfigurationVersion: versionOf(1), registration: held, targetId },
                CALLER_PRINCIPAL,
              ),
            ),
          ),
        );
        expect(claimed.result).toMatchObject({ configurationVersion: 2, invalidated: false, outcome: 'UPDATED' });
        const activated = yield* activate(0);
        expect(activated.result).toMatchObject({ activationEpoch: 1, outcome: 'ACTIVATED' });
        expect(activated.announced).toHaveLength(1);
        const again = yield* activate(1);
        expect(again.result).toMatchObject({ outcome: 'ALREADY_ACTIVE' });
        expect(again.announced).toEqual([]);
        expect(yield* failureTag(activate(0))).toBe('ActivationEpochConflict');

        // A request records an intent; nothing is reported as issued by it.
        const refresh = yield* act(world, tenantId, (operations, collector) =>
          operations.requestManualRefresh(
            collector,
            { expectedActivationEpoch: epochOf(1), targetId },
            CALLER_PRINCIPAL,
            REQUEST_ID,
          ),
        );
        expect(refresh.result).toMatchObject({ outcome: 'REQUESTED' });
        const pending = yield* read(world, tenantId, (reads) => reads.statusSummary(targetId));
        yield* Schema.encodeEffect(StatusSummaryResponseContract)(pending);
        expect(pending).toMatchObject({
          itemProblems: { state: 'NOT_ATTEMPTED' },
          openRefreshRequestsOmitted: 0,
          serving: { reason: 'NOT_ISSUED', state: 'REFUSED' },
          target: { displayName: 'Heureka CZ', intent: { epoch: 1, state: 'ACTIVE' } },
        });
        expect(pending.openRefreshRequests).toHaveLength(2);
        expect(pending).not.toHaveProperty('published');
        expect(pending).not.toHaveProperty('lastIssuance');

        const exclude = excluding(world, tenantId, targetId);
        const excluded = yield* exclude(2, true);
        expect(excluded.result).toMatchObject({ configurationVersion: 3, invalidated: true, outcome: 'UPDATED' });
        expect(yield* failureTag(exclude(2, false))).toBe('ConfigurationVersionConflict');
        const unchanged = yield* exclude(3, true);
        expect(unchanged.result).toMatchObject({ configurationVersion: 3, outcome: 'UNCHANGED' });
        expect(unchanged.announced).toEqual([]);
        const explained = yield* read(world, tenantId, (reads) =>
          reads.itemExplanation({ item: { _tag: 'OfferItem', selection }, targetId }),
        );
        yield* Schema.encodeEffect(ItemExplanationResponseContract)(explained);
        expect(explained).toMatchObject({
          conclusion: 'NOTHING_PUBLISHED',
          coverage: { state: 'NOT_ATTEMPTED' },
          excludedByTenant: true,
          itemKey: itemIdentityKey({ _tag: 'OfferItem', selection }),
        });

        const detail = yield* read(world, tenantId, (reads) => reads.targetDetail(targetId));
        yield* Schema.encodeEffect(TargetDetailResponseContract)(detail);
        expect(detail).toMatchObject({
          publicDocumentKey: testPublicKeyOf(tenantId, targetId),
          registration: { accountKey: account, state: 'HELD' },
        });
        expect(detail.entries.map(({ kind }) => kind)).toEqual(['EXCLUSION']);

        // Another recipient is another target.
        expect(
          yield* failureTag(
            act(world, tenantId, (operations, collector) =>
              decodeRegistration('another-account').pipe(
                Effect.flatMap((other) =>
                  operations.updateConfiguration(
                    collector,
                    { expectedConfigurationVersion: versionOf(3), registration: other, targetId },
                    CALLER_PRINCIPAL,
                  ),
                ),
              ),
            ),
          ),
        ).toBe('RegistrationChangeRefused');

        const second = yield* createTarget(world, tenantId, yield* feedPayload);
        const claimSecond = act(world, tenantId, (operations, collector) =>
          decodeRegistration(account).pipe(
            Effect.flatMap((held) =>
              operations.updateConfiguration(
                collector,
                { expectedConfigurationVersion: versionOf(1), registration: held, targetId: second.result.targetId },
                CALLER_PRINCIPAL,
              ),
            ),
          ),
        );
        expect(yield* failureTag(claimSecond)).toBe('RegistrationScopeClaimed');
        const attest = act(world, tenantId, (operations) =>
          operations.attestRegistrationRelease({ attestationRef: 'ticket-1', targetId }, CALLER_PRINCIPAL),
        );
        expect(yield* failureTag(attest)).toBe('TargetStillActive');

        // Taking the exclusion back only lets the eligibility rules judge the offer again: nothing is forced in.
        const restored = yield* exclude(3, false);
        expect(restored.result).toMatchObject({ configurationVersion: 4, invalidated: false, outcome: 'UPDATED' });
        expect(restored.announced).toHaveLength(1);

        const withdrawn = yield* deactivate(world, tenantId, {
          expectedActivationEpoch: epochOf(1),
          output: 'HEUREKA',
          targetId,
        });
        expect(withdrawn.result).toMatchObject({ activationEpoch: 1, outcome: 'WITHDRAWN' });
        expect(withdrawn.announced).toHaveLength(1);
        const actor = yield* world.select(
          Schema.Struct({ requested_by_principal_id: Schema.String }),
          `SELECT requested_by_principal_id::text FROM ${S}.withdrawal WHERE target_id = $1`,
          [targetId],
        );
        expect(actor[0]?.requested_by_principal_id).toBe(CALLER_PRINCIPAL);
        const stopped = yield* read(world, tenantId, (reads) => reads.statusSummary(targetId));
        yield* Schema.encodeEffect(StatusSummaryResponseContract)(stopped);
        expect(stopped).toMatchObject({
          serving: { reason: 'WITHDRAWN', state: 'REFUSED' },
          withdrawal: { epoch: 1, state: 'ACCEPTED' },
        });
        const withdrawalId = yield* Schema.decodeUnknownEffect(WithdrawalIdSchema)(stopped.withdrawal?.withdrawalId);
        const outcome = yield* read(world, tenantId, (reads) =>
          reads.operationOutcome({ operation: { _tag: 'Withdrawal', withdrawalId }, targetId }),
        );
        yield* Schema.encodeEffect(OperationOutcomeResponseContract)(outcome);
        expect(Predicate.isTagged(outcome, 'WithdrawalOutcome')).toBe(true);
        expect(outcome).toMatchObject({ requestedByCaller: true, state: 'ACCEPTED' });
        const recover = act(world, tenantId, (operations, collector) =>
          operations.recoverTarget(
            collector,
            { expectedActivationEpoch: epochOf(1), targetId },
            CALLER_PRINCIPAL,
            REQUEST_ID,
          ),
        );
        expect(yield* failureTag(recover)).toBe('FeedReactivationRefused');
        const lateRefresh = act(world, tenantId, (operations, collector) =>
          operations.requestManualRefresh(
            collector,
            { expectedActivationEpoch: epochOf(1), targetId },
            CALLER_PRINCIPAL,
            REQUEST_ID,
          ),
        );
        expect(yield* failureTag(lateRefresh)).toBe('TargetNotActive');

        const released = yield* attest;
        expect(released.result).toMatchObject({ outcome: 'RELEASED' });
        expect((yield* attest).result).toMatchObject({ outcome: 'ALREADY_RELEASED' });
        expect((yield* claimSecond).result).toMatchObject({ outcome: 'UPDATED' });
      }),
    ),
  );

  suite.effect('a feed keeps its own settings; adding one asks its owner and taking one back does not', () =>
    Effect.scoped(
      Effect.gen(function* verifyFeedSettings() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const { targetId } = (yield* createTarget(world, tenantId, yield* feedPayload)).result;
        const categoryId = yield* uuid;
        const mapCategory = (version: number, recipientCategory: string | null) =>
          setCategory(world, tenantId, {
            categoryId,
            expectedConfigurationVersion: version,
            mapping: recipientCategory === null ? null : { appliesTo: 'DIRECT', recipientCategory },
            targetId,
          });

        // The value has to be one the recipient takes, and its owner has to confirm what it names.
        expect(yield* failureTag(mapCategory(1, 'Elektronika'))).toBe('ConfigurationValueRefused');
        const unasked = mapCategory(1, 'Elektronika | Telefony').pipe(
          Effect.provide(CatalogCategoryConfirmationPortUnavailable),
        );
        expect(yield* failureTag(unasked)).toBe('ConfigurationVerificationUnavailable');
        expect((yield* mapCategory(1, 'Elektronika | Telefony')).result).toMatchObject({ configurationVersion: 2 });
        const overridden = yield* setOverride(world, tenantId, {
          expectedConfigurationVersion: 2,
          override: { recipientCategory: 'Elektronika | Mobily' },
          selection: testSelection,
          targetId,
        });
        expect(overridden.result).toMatchObject({ configurationVersion: 3 });

        const configured = { ...testSelection, ...configurationOf(1) };
        const unnamed = { expectedConfigurationVersion: 3, selectConfigurations: [testSelection], targetId };
        expect(yield* failureTag(configure(world, tenantId, unnamed))).toBe('ConfigurationValueRefused');
        const selected = yield* configure(world, tenantId, {
          expectedConfigurationVersion: 3,
          selectConfigurations: [configured],
          targetId,
        });
        expect(selected.result).toMatchObject({ configurationVersion: 4, invalidated: false, outcome: 'UPDATED' });
        const detail = yield* read(world, tenantId, (reads) => reads.targetDetail(targetId));
        expect(detail.entries.map(({ kind }) => kind).toSorted()).toEqual([
          'CATEGORY_MAPPING',
          'OFFER_OVERRIDE',
          'PRODUCT_CONFIGURATION_SELECTION',
        ]);

        // Taking settings back needs no owner.
        const removed = yield* mapCategory(4, null).pipe(Effect.provide(CatalogCategoryConfirmationPortUnavailable));
        expect(removed.result).toMatchObject({ configurationVersion: 5, outcome: 'UPDATED' });
        const deselected = yield* configure(world, tenantId, {
          deselectConfigurations: [configured],
          expectedConfigurationVersion: 5,
          targetId,
        }).pipe(Effect.provide(testOwnerPorts()));
        expect(deselected.result).toMatchObject({ configurationVersion: 6, outcome: 'UPDATED' });
        const remaining = yield* read(world, tenantId, (reads) => reads.targetDetail(targetId));
        expect(remaining.entries.map(({ kind }) => kind)).toEqual(['OFFER_OVERRIDE']);
      }),
    ),
  );

  suite.effect('keeps the recipient category list the operator supplies, with its source and date', () =>
    Effect.scoped(
      Effect.gen(function* verifyCategoryList() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const { targetId } = (yield* createTarget(world, tenantId, yield* feedPayload)).result;
        const supply = (version: number, categoryList: Schema.Json) =>
          configure(world, tenantId, { categoryList, expectedConfigurationVersion: version, targetId });
        const list = {
          asOf: '2026-12-01',
          categories: ['Elektronika | Telefony'],
          source: 'https://example.test/list',
        };

        expect((yield* supply(1, list)).result).toMatchObject({ configurationVersion: 2 });
        expect((yield* supply(2, list)).result).toMatchObject({ outcome: 'UNCHANGED' });
        expect((yield* supply(2, null)).result).toMatchObject({ configurationVersion: 3 });
        const held = yield* world.select(
          Schema.Struct({ retired_version: Schema.OptionFromNullOr(Schema.Int), value: Schema.Unknown }),
          `SELECT retired_version, value FROM ${S}.configuration_entry WHERE tenant_id = $1 AND kind = 'CATEGORY_LIST'`,
          [tenantId],
        );
        expect(held).toEqual([{ retired_version: Option.some(3), value: list }]);
      }),
    ),
  );

  suite.effect('a sitemap is active on creation, refreshes on request and keeps the interval it was given', () =>
    Effect.scoped(
      Effect.gen(function* verifySitemap() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const created = yield* createTarget(world, tenantId, yield* sitemapPayload);
        const { targetId } = created.result;
        expect(created.result).toMatchObject({ activationEpoch: 1, intentState: 'ACTIVE' });
        expect(created.announced).toHaveLength(1);

        const interval = (expectedScheduleVersion: number, intervalSeconds: number) =>
          act(world, tenantId, (operations) =>
            operations.setRefreshInterval({ expectedScheduleVersion, intervalSeconds, targetId }),
          );
        expect((yield* interval(1, 3600)).result).toMatchObject({ outcome: 'UPDATED', scheduleVersion: 2 });
        expect((yield* interval(2, 3600)).result).toMatchObject({ outcome: 'UNCHANGED', scheduleVersion: 2 });
        expect(yield* failureTag(interval(1, 7200))).toBe('ScheduleVersionConflict');

        const recover = act(world, tenantId, (operations, collector) =>
          operations.recoverTarget(
            collector,
            { expectedActivationEpoch: epochOf(1), targetId },
            CALLER_PRINCIPAL,
            REQUEST_ID,
          ),
        );
        expect((yield* recover).result).toMatchObject({ outcome: 'REFRESH_REQUESTED' });

        const target = seededOf(tenantId, targetId, 'SITEMAP');
        yield* issue(world, target, yield* stageFile(world, target));
        const current = yield* recover;
        expect(current.result).toMatchObject({ outcome: 'ALREADY_CURRENT' });
        expect(current.announced).toEqual([]);

        const status = yield* read(world, tenantId, (reads) => reads.statusSummary(targetId));
        yield* Schema.encodeEffect(StatusSummaryResponseContract)(status);
        expect(status).toMatchObject({
          published: { activationEpoch: 1, itemCount: 1, receipt: 'RECEIPT_UNKNOWN' },
          serving: { state: 'NOT_REFUSED_BY_STORED_STATE' },
        });
        expect(status.history.issuances).toHaveLength(1);
        const listed = yield* read(world, tenantId, (reads) => reads.listTargets({}));
        yield* Schema.encodeEffect(ListTargetsResponseContract)(listed);
        expect(listed.items).toEqual([expect.objectContaining({ published: true, targetId })]);
      }),
    ),
  );

  suite.effect('a failed attempt keeps the published revision and counts only the items its report names', () =>
    Effect.scoped(
      Effect.gen(function* verifyFailedAttempt() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const { targetId } = (yield* createTarget(world, tenantId, yield* sitemapPayload)).result;
        const target = seededOf(tenantId, targetId, 'SITEMAP');
        const revisionId = yield* stageFile(world, target);
        yield* issue(world, target, revisionId);
        const attempt = yield* startedAttempt(world, target);
        yield* world.inTenant(tenantId, (transaction) =>
          world.services(transaction).staging.stage({
            attemptId: attempt.attemptId,
            contextVerified: true,
            fencingToken: attempt.fencingToken,
            outcome: {
              _tag: 'NotBuilt',
              code: 'PRICE_UNVERIFIABLE',
              detail: 'The price owner is unavailable',
              evidence: [],
              reason: 'MANDATORY_FACT_UNVERIFIABLE',
              report: {
                ineligible: [{ key: 'item-a', reason: 'ADDRESS_NOT_FOUND' }],
                missing: [
                  { key: 'item-a', reason: 'OWNER_UNAVAILABLE' },
                  { key: itemIdentityKey({ _tag: 'OfferItem', selection }), reason: 'OWNER_UNAVAILABLE' },
                ],
                omitted: { missing: 7 },
                withoutLastmod: [{ key: 'item-c', reason: 'NO_LASTMOD' }],
              },
            },
          }),
        );
        const status = yield* read(world, tenantId, (reads) => reads.statusSummary(targetId));
        yield* Schema.encodeEffect(StatusSummaryResponseContract)(status);
        expect(status).toMatchObject({
          latestAttempt: { state: 'FAILED' },
          published: { revisionId },
          serving: { state: 'NOT_REFUSED_BY_STORED_STATE' },
        });
        expect(status.latestAttempt?.failureReason).toContain('MANDATORY_FACT_UNVERIFIABLE');
        const problems = yield* read(world, tenantId, (reads) => reads.problemGroups({ targetId }));
        yield* Schema.encodeEffect(ProblemGroupsResponseContract)(problems);
        // Two reasons for one item count it once, and a cut report is never presented as the whole number.
        expect(problems).toMatchObject({
          affectedItems: { count: 2, exact: false },
          coverage: { basis: 'CURRENT', state: 'PARTIAL' },
          excludedByTenant: 0,
        });
        const unavailableOwner = problems.groups.find(({ reason }) => reason === 'OWNER_UNAVAILABLE');
        expect(unavailableOwner).toMatchObject({
          effect: 'HELD_BACK',
          guidance: { certainty: 'UNVERIFIED' },
          items: { count: 2, exact: false },
        });
        expect(problems.groups.find(({ reason }) => reason === 'NO_LASTMOD')).toMatchObject({ effect: 'NOTE' });
        // The named offer is explained as unverified, not as refused, and no price stands in for the missing fact.
        const held = yield* read(world, tenantId, (reads) =>
          reads.itemExplanation({ item: { _tag: 'OfferItem', selection }, targetId }),
        );
        yield* Schema.encodeEffect(ItemExplanationResponseContract)(held);
        expect(held).toMatchObject({
          conclusion: 'HELD_BACK_IN_LATEST_ATTEMPT',
          findings: [{ guidance: { certainty: 'UNVERIFIED' }, reason: 'OWNER_UNAVAILABLE' }],
          publishedRevision: { revisionId },
        });
      }),
    ),
  );

  suite.effect('an issued file explains the offer its build left out (#1742)', () =>
    Effect.scoped(
      Effect.gen(function* verifyOmittedOffer() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const { targetId } = (yield* createTarget(world, tenantId, yield* sitemapPayload)).result;
        const target = seededOf(tenantId, targetId, 'SITEMAP');
        const revisionId = yield* stageFile(world, target, {
          ineligible: [{ key: itemIdentityKey({ _tag: 'OfferItem', selection }), reason: 'ADDRESS_NOT_FOUND' }],
          missing: [],
          withoutLastmod: [],
        });
        yield* issue(world, target, revisionId);

        const problems = yield* read(world, tenantId, (reads) => reads.problemGroups({ targetId }));
        yield* Schema.encodeEffect(ProblemGroupsResponseContract)(problems);
        expect(problems).toMatchObject({
          affectedItems: { count: 1, exact: true },
          coverage: { attemptState: 'COMPLETED', state: 'RECORDED' },
          groups: [{ effect: 'HELD_BACK', reason: 'ADDRESS_NOT_FOUND' }],
        });
        expect(problems).not.toHaveProperty('attemptReason');
        const explained = yield* read(world, tenantId, (reads) =>
          reads.itemExplanation({ item: { _tag: 'OfferItem', selection }, targetId }),
        );
        yield* Schema.encodeEffect(ItemExplanationResponseContract)(explained);
        expect(explained).toMatchObject({
          conclusion: 'HELD_BACK_IN_LATEST_ATTEMPT',
          findings: [{ reason: 'ADDRESS_NOT_FOUND' }],
          publishedRevision: { revisionId },
        });
        // The report belongs to the finished attempt and is kept as it was written.
        const rewritten = yield* world
          .run(`UPDATE ${S}.generation_attempt SET build_report = NULL WHERE tenant_id = $1 AND target_id = $2`, [
            tenantId,
            targetId,
          ])
          .pipe(Effect.flip, Effect.map(Predicate.isNotUndefined));
        expect(rewritten).toBe(true);
      }),
    ),
  );

  suite.effect('a sitemap item is explained in its own language, and each way of building nothing reads apart', () =>
    Effect.scoped(
      Effect.gen(function* verifyLanguagesAndStops() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const { targetId } = (yield* createTarget(world, tenantId, yield* sitemapPayload)).result;
        const target = seededOf(tenantId, targetId, 'SITEMAP');
        yield* issue(
          world,
          target,
          yield* stageFile(world, target, {
            ineligible: [{ key: itemIdentityKey(homepageIn('en')), reason: 'ADDRESS_NOT_FOUND' }],
            missing: [],
            withoutLastmod: [],
          }),
        );
        const explained = (language: string) =>
          read(world, tenantId, (reads) => reads.itemExplanation({ item: homepageIn(language), targetId }));
        expect(yield* explained('en')).toMatchObject({
          conclusion: 'HELD_BACK_IN_LATEST_ATTEMPT',
          findings: [{ reason: 'ADDRESS_NOT_FOUND' }],
        });
        expect(yield* explained('cs')).toMatchObject({ findings: [] });
        expect((yield* explained('cs')).conclusion).not.toBe('HELD_BACK_IN_LATEST_ATTEMPT');

        // Proven empty, not established and refused are three different stops, in both Reads.
        for (const reason of ['NO_ELIGIBLE_ITEMS', 'ELIGIBLE_SET_NOT_ESTABLISHED', 'OWNER_REFUSED_CONTEXT'] as const) {
          const attempt = yield* startedAttempt(world, target);
          yield* world.inTenant(tenantId, (transaction) =>
            world.services(transaction).staging.stage({
              attemptId: attempt.attemptId,
              contextVerified: reason !== 'OWNER_REFUSED_CONTEXT',
              fencingToken: attempt.fencingToken,
              outcome: { _tag: 'NotBuilt', code: reason, detail: 'Stated by the builder', evidence: [], reason },
            }),
          );
          const status = yield* read(world, tenantId, (reads) => reads.statusSummary(targetId));
          expect(status.latestAttempt?.failureReason).toContain(reason);
          const problems = yield* read(world, tenantId, (reads) => reads.problemGroups({ targetId }));
          expect(problems).toMatchObject({ attemptReason: { reason: expect.stringContaining(reason) } });
        }
      }),
    ),
  );

  suite.effect('a rule taken back or a new epoch is not read as holding an item until the next build', () =>
    Effect.scoped(
      Effect.gen(function* verifySupersededObservation() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const payload = yield* feedPayload;
        const bound = yield* decodeRegistration(yield* uuid);
        const { targetId } = (yield* createTarget(world, tenantId, { ...payload, registration: bound })).result;
        const target = seededOf(tenantId, targetId, 'HEUREKA');
        const epoch = (value: number) => ({ expectedActivationEpoch: epochOf(value), targetId });
        const activate = (value: number) =>
          act(world, tenantId, (operations, collector) =>
            operations.activateFeed(collector, { ...epoch(value), output: 'HEUREKA' }, CALLER_PRINCIPAL),
          );
        const exclude = excluding(world, tenantId, targetId);
        yield* activate(0);
        yield* exclude(1, true);
        const excludedKey = itemIdentityKey({ _tag: 'OfferItem', selection });
        yield* issue(
          world,
          target,
          yield* stageFile(world, target, {
            ineligible: [],
            missing: [],
            unmatchedRules: [{ key: selectionPartOfKey(excludedKey), reason: 'EXCLUSION' }],
            withheld: [
              { key: excludedKey, reason: 'TENANT_EXCLUDED' },
              { detail: 'PRICE: NOT_FOUND', key: 'item-b', reason: 'OWNER_ABSENT' },
            ],
            withoutLastmod: [],
          }),
        );
        const problems = read(world, tenantId, (reads) => reads.problemGroups({ targetId }));
        const explained = read(world, tenantId, (reads) =>
          reads.itemExplanation({ item: { _tag: 'OfferItem', selection }, targetId }),
        );
        const current = yield* problems;
        expect(current).toMatchObject({
          affectedItems: { count: 2 },
          coverage: { activationEpoch: 1, basis: 'CURRENT' },
        });
        expect((yield* explained).conclusion).toBe('EXCLUDED_BY_TENANT');

        yield* exclude(2, false);
        const pending = yield* explained;
        yield* Schema.encodeEffect(ItemExplanationResponseContract)(pending);
        expect(pending).toMatchObject({
          conclusion: 'AWAITING_REFRESH',
          coverage: { basis: 'SUPERSEDED' },
          excludedByTenant: false,
          findings: [],
        });
        const restored = yield* problems;
        yield* Schema.encodeEffect(ProblemGroupsResponseContract)(restored);
        // What another owner established stays listed, marked as of the superseded attempt.
        expect(restored).toMatchObject({
          affectedItems: { count: 1 },
          coverage: { basis: 'SUPERSEDED' },
          groups: [{ reason: 'OWNER_ABSENT' }],
        });
        expect(restored.groups).toHaveLength(1);

        yield* deactivate(world, tenantId, { ...epoch(1), output: 'HEUREKA' });
        yield* activate(1);
        expect(yield* explained).toMatchObject({
          conclusion: 'NOTHING_PUBLISHED',
          coverage: { activationEpoch: 1, basis: 'SUPERSEDED' },
          findings: [],
        });
      }),
    ),
  );

  suite.effect('an invalidation supersedes what was observed, and a port text is never shown', () =>
    Effect.scoped(
      Effect.gen(function* verifyInvalidationAndText() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const payload = yield* sitemapPayload;
        const { targetId } = (yield* createTarget(world, tenantId, payload)).result;
        const target = seededOf(tenantId, targetId, 'SITEMAP');
        yield* issue(world, target, yield* stageFile(world, target));
        const leak = 'GET https://prices.internal/v1?access_token=abc123secret failed';
        const attempt = yield* startedAttempt(world, target);
        yield* world.inTenant(tenantId, (transaction) =>
          world.services(transaction).staging.stage({
            attemptId: attempt.attemptId,
            contextVerified: true,
            fencingToken: attempt.fencingToken,
            outcome: {
              _tag: 'NotBuilt',
              code: 'EVIDENCE_MISSING',
              detail: leak,
              evidence: [],
              reason: 'MANDATORY_FACT_UNVERIFIABLE',
              report: {
                ineligible: [],
                missing: [
                  { detail: leak, key: itemIdentityKey({ _tag: 'OfferItem', selection }), reason: 'INDETERMINATE' },
                ],
                withoutLastmod: [],
              },
            },
          }),
        );
        const status = read(world, tenantId, (reads) => reads.statusSummary(targetId));
        const explained = read(world, tenantId, (reads) =>
          reads.itemExplanation({ item: { _tag: 'OfferItem', selection }, targetId }),
        );
        expect(yield* status).toMatchObject({
          itemProblems: { basis: 'CURRENT' },
          latestAttempt: { failureDetail: { detail: '[withheld]' } },
        });
        expect(yield* explained).toMatchObject({
          conclusion: 'HELD_BACK_IN_LATEST_ATTEMPT',
          findings: [{ detail: '[withheld]', reason: 'INDETERMINATE' }],
        });

        yield* world.inTenant(tenantId, (transaction) =>
          invalidationIntakeOver(transaction).record(refreshCollector(), {
            observedAt: new Date(0),
            owner: 'CONTENT',
            principalId: CALLER_PRINCIPAL,
            reason: 'OWNER_SIGNAL',
            signalKey: 'signal-1',
            storefrontApplicationId: payload.context.application.storefrontApplicationId,
            subjectKey: leak,
          }),
        );
        const invalidated = yield* status;
        yield* Schema.encodeEffect(StatusSummaryResponseContract)(invalidated);
        expect(invalidated).toMatchObject({
          history: { invalidations: [{ subjectKey: '[withheld]' }] },
          itemProblems: { basis: 'SUPERSEDED' },
        });
        expect((yield* explained).conclusion).not.toBe('HELD_BACK_IN_LATEST_ATTEMPT');
      }),
    ),
  );

  suite.effect('every item of a kept report can be listed page by page, and what was left out is counted', () =>
    Effect.scoped(
      Effect.gen(function* verifyPaging() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const { targetId } = (yield* createTarget(world, tenantId, yield* sitemapPayload)).result;
        const target = seededOf(tenantId, targetId, 'SITEMAP');
        const ineligible = Array.from({ length: 60 }, (_, index) => ({
          key: `item-${String(index)}`,
          reason: 'ADDRESS_NOT_FOUND',
        }));
        yield* issue(world, target, yield* stageFile(world, target, { ineligible, missing: [], withoutLastmod: [] }));
        const page = (itemKeyOffset?: number) =>
          read(world, tenantId, (reads) =>
            reads.problemGroups(itemKeyOffset === undefined ? { targetId } : { itemKeyOffset, targetId }),
          );
        const first = yield* page();
        yield* Schema.encodeEffect(ProblemGroupsResponseContract)(first);
        expect(first).toMatchObject({
          affectedItems: { count: 50, exact: false },
          entriesOmitted: { heldBack: 10, notes: 0, settings: 0 },
          nextItemKeyOffset: 20,
        });
        const second = yield* page(20);
        expect(second).toMatchObject({ nextItemKeyOffset: 40 });
        const last = yield* page(40);
        expect(last).not.toHaveProperty('nextItemKeyOffset');
        const listed = [first, second, last].flatMap(({ groups }) => groups.flatMap(({ itemKeys }) => itemKeys));
        expect(listed).toEqual(ineligible.slice(0, 50).map(({ key }) => key));
      }),
    ),
  );

  suite.effect('the list of targets applies its access filter before it pages', () =>
    Effect.scoped(
      Effect.gen(function* verifyListAccess() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const create = feedPayload.pipe(
          Effect.flatMap((payload) => createTarget(world, tenantId, payload)),
          Effect.map(({ result }) => result.targetId),
        );
        const targets = [yield* create, yield* create, yield* create].toSorted();
        const only: ListAccessPredicate = {
          groups: [
            {
              clauses: [
                {
                  conditions: [
                    {
                      _tag: 'RecordKeyIn',
                      recordKeys: [RecordKeySchema.make(String(targets[0])), RecordKeySchema.make(String(targets[2]))],
                    },
                  ],
                },
              ],
            },
          ],
        };
        const list = (listAccess: ListAccessPredicate, after?: (typeof targets)[number]) =>
          read(
            world,
            tenantId,
            (reads) => reads.listTargets(after === undefined ? { pageSize: 1 } : { after, pageSize: 1 }),
            listAccess,
          );
        const page = yield* list(only);
        expect(page.items.map(({ targetId }) => targetId)).toEqual([targets[0]]);
        const next = yield* list(only, page.next);
        expect(next.items.map(({ targetId }) => targetId)).toEqual([targets[2]]);
        expect(next).not.toHaveProperty('next');
        // A target has no assignee, so a filter by one describes no row.
        const team = yield* Schema.decodeUnknownEffect(ListAccessConditionSchema)({
          _tag: 'TeamMemberOf',
          teamIds: [tenantId],
        });
        const assigned: ListAccessPredicate = { groups: [{ clauses: [{ conditions: [team] }] }] };
        expect((yield* list(assigned)).items).toEqual([]);
      }),
    ),
  );

  suite.effect('asking again for a refresh nobody has taken yet records and announces nothing', () =>
    Effect.scoped(
      Effect.gen(function* verifyCoalescing() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const payload = yield* feedPayload;
        const bound = yield* decodeRegistration(yield* uuid);
        const { targetId } = (yield* createTarget(world, tenantId, { ...payload, registration: bound })).result;
        yield* act(world, tenantId, (operations, collector) =>
          operations.activateFeed(
            collector,
            { expectedActivationEpoch: epochOf(0), output: 'HEUREKA', targetId },
            CALLER_PRINCIPAL,
          ),
        );
        const request = act(world, tenantId, (operations, collector) =>
          uuid.pipe(
            Effect.flatMap((requestId) =>
              operations.requestManualRefresh(
                collector,
                { expectedActivationEpoch: epochOf(1), targetId },
                CALLER_PRINCIPAL,
                requestId,
              ),
            ),
          ),
        );
        const first = yield* request;
        expect(first.announced).toHaveLength(1);
        const second = yield* request;
        expect(second.announced).toEqual([]);
        expect(second.result).toEqual(first.result);

        // A build that started after the request may not answer a later one, so that one is recorded.
        yield* startedAttempt(world, seededOf(tenantId, targetId, 'HEUREKA'));
        const third = yield* request;
        expect(third.announced).toHaveLength(1);
        expect(third.result.refreshIntentId).not.toBe(first.result.refreshIntentId);
        expect((yield* request).announced).toEqual([]);
      }),
    ),
  );

  suite.effect('another Tenant learns nothing and changes nothing', () =>
    Effect.scoped(
      Effect.gen(function* verifyIsolation() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const other = yield* uuid;
        const { targetId } = (yield* createTarget(world, tenantId, yield* sitemapPayload)).result;
        expect((yield* read(world, other, (reads) => reads.listTargets({}))).items).toEqual([]);
        const attempts = [
          failureTag(read(world, other, (reads) => reads.targetDetail(targetId))),
          failureTag(read(world, other, (reads) => reads.statusSummary(targetId))),
          failureTag(read(world, other, (reads) => reads.problemGroups({ targetId }))),
          failureTag(
            read(world, other, (reads) => reads.itemExplanation({ item: { _tag: 'OfferItem', selection }, targetId })),
          ),
          failureTag(
            read(world, other, (reads) =>
              reads.operationOutcome({
                operation: { _tag: 'Configuration', configurationVersion: versionOf(1) },
                targetId,
              }),
            ),
          ),
          failureTag(
            act(world, other, (operations, collector) =>
              operations.recoverTarget(
                collector,
                { expectedActivationEpoch: epochOf(1), targetId },
                CALLER_PRINCIPAL,
                REQUEST_ID,
              ),
            ),
          ),
          failureTag(
            act(world, other, (operations) =>
              operations.setRefreshInterval({ expectedScheduleVersion: 1, intervalSeconds: 3600, targetId }),
            ),
          ),
        ];
        for (const attempt of attempts) {
          expect(yield* attempt).toBe('TargetUnknown');
        }
      }),
    ),
  );

  suite.effect('an owner that cannot be asked leaves nothing behind', () =>
    Effect.scoped(
      Effect.gen(function* verifyOwnerOutage() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const payload = yield* sitemapPayload;
        expect(yield* failureTag(createTarget(world, tenantId, payload).pipe(Effect.provide(testOwnerPorts())))).toBe(
          'ContextVerificationUnavailable',
        );
        expect((yield* read(world, tenantId, (reads) => reads.listTargets({}))).items).toEqual([]);
      }),
    ),
  );

  suite.effect('a feed language its recipient does not take is refused when the target is created', () =>
    Effect.scoped(
      Effect.gen(function* verifyRecipientLanguage() {
        const world = yield* makeLifecycleWorld;
        const tenantId = yield* uuid;
        const { context } = yield* feedContextPayload;
        const payload = yield* Schema.decodeUnknownEffect(CreateTargetPayloadSchema)({
          context: { ...context, language: 'de' },
        });
        expect(yield* failureTag(createTarget(world, tenantId, payload))).toBe('PublicationContextRefused');
        expect((yield* read(world, tenantId, (reads) => reads.listTargets({}))).items).toEqual([]);
      }),
    ),
  );
});
