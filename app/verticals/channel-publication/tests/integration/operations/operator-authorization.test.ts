import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { createActionCollector } from '@app/core-runtime/testing/actions';
import { Effect, Layer, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { makeChannelPublicationApiRuntime } from '../../../api/index.ts';
import { activateFeedAction } from '../../../src/actions/activate-feed.action.ts';
import { ListTargetsResponseContract } from '../../../shared/diagnostic-contracts.ts';
import { CreateTargetPayloadSchema } from '../../../shared/operator-contracts.ts';
import { ActivationEpochSchema, ConfigurationVersionSchema } from '../../../src/domain/identifiers.ts';
import { targetOperationsService } from '../../../src/services/target-operations.service.ts';
import {
  feedContextPayload,
  operatorOwners,
  sitemapContextPayload,
  testSelection,
} from '../../support/operator-owners.fixture.ts';
import { mountChannelPublication } from '../../support/operator-http.fixture.ts';
import type { Caller } from '../../support/operator-http.fixture.ts';
import { uuid } from '../../support/schema-world.fixture.ts';

/*
 * #1743: who may read and change publication targets, asked through the mounted HTTP routes of the production assembly
 * against real SpiceDB and Core's Current access. Owners stay unbound behind those routes, so an authorized change that
 * needs one is refused as unavailable. Targets are set up through the operator operations with test owners, which only
 * stands in for what an owner would have confirmed.
 */

type Mounted = Effect.Success<ReturnType<typeof mountChannelPublication>>;

/** A sitemap and an activated feed of one Tenant, created by the given Principal through the operator operations. */
const seedTargets = Effect.fnUntraced(function* seedTargets(mounted: Mounted, operator: Caller) {
  const { principalId, tenantId } = operator;
  const decode = Schema.decodeUnknownEffect(CreateTargetPayloadSchema);
  const sitemap = yield* sitemapContextPayload.pipe(Effect.flatMap(decode));
  const feed = yield* feedContextPayload.pipe(
    Effect.flatMap((payload) =>
      decode({
        ...payload,
        registration: { accountKey: tenantId, sourceKey: 'eshop-feed', targetCountry: 'CZ' },
      }),
    ),
  );
  return yield* mounted.inTenant(tenantId, (transaction) =>
    Effect.gen(function* seed() {
      const operations = yield* targetOperationsService(transaction);
      const collector = createActionCollector(
        activateFeedAction.descriptor.domainEvents,
        'commerce.channel-publication',
        activateFeedAction.descriptor.accessEvidencePolicy,
      );
      const createdSitemap = yield* operations.createTarget({ collector, payload: sitemap, principalId });
      const createdFeed = yield* operations.createTarget({ collector, payload: feed, principalId });
      yield* operations.activateFeed(
        collector,
        {
          expectedActivationEpoch: ActivationEpochSchema.make(0),
          output: 'HEUREKA',
          targetId: createdFeed.targetId,
        },
        principalId,
      );
      return { feed: createdFeed.targetId, sitemap: createdSitemap.targetId };
    }).pipe(Effect.provide(operatorOwners)),
  );
});

const StoredState = Schema.Array(
  Schema.Struct({
    activation_epoch: Schema.Number,
    configuration_version: Schema.Number,
    intent_state: Schema.String,
    interval_seconds: Schema.Number,
    refresh_requests: Schema.Number,
  }),
);

const storedState = (mounted: Mounted, tenantId: string) =>
  mounted.administrator`
    SELECT target.activation_epoch::int,
           target.current_configuration_version::int AS configuration_version,
           target.intent_state,
           schedule.interval_seconds::int,
           (SELECT count(*) FROM channel_publication.refresh_intent AS request
             WHERE request.tenant_id = target.tenant_id AND request.target_id = target.id)::int AS refresh_requests
      FROM channel_publication.publication_target AS target
      JOIN channel_publication.refresh_schedule AS schedule
        ON schedule.tenant_id = target.tenant_id AND schedule.target_id = target.id
     WHERE target.tenant_id = ${tenantId}
     ORDER BY target.output
  `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(StoredState)), Effect.orDie);

/** Every operator change with a payload that is valid for the seeded targets. */
const changesOf = (targets: { readonly feed: string; readonly sitemap: string }, newTarget: Schema.Json) => {
  const epoch = { expectedActivationEpoch: ActivationEpochSchema.make(1), targetId: targets.feed };
  const configured = { expectedConfigurationVersion: ConfigurationVersionSchema.make(1), targetId: targets.feed };
  return [
    ['create-target', newTarget],
    ['activate-feed', { ...epoch, output: 'HEUREKA' }],
    ['deactivate-feed', { ...epoch, output: 'HEUREKA' }],
    ['request-manual-refresh', epoch],
    ['recover-target', { expectedActivationEpoch: 1, targetId: targets.sitemap }],
    ['set-refresh-interval', { expectedScheduleVersion: 1, intervalSeconds: 3600, targetId: targets.feed }],
    ['set-category-mapping', { ...configured, categoryId: '00000000-0000-4000-8000-000000000002', mapping: null }],
    ['set-offer-override', { ...configured, override: null, selection: testSelection }],
    ['change-exclusion', { ...configured, excluded: true, selection: testSelection }],
    ['update-configuration', { ...configured, displayName: 'Renamed' }],
    ['attest-registration-release', { attestationRef: 'ticket-1', targetId: targets.feed }],
  ] as const satisfies readonly (readonly [string, Schema.Json])[];
};

const diagnosticsOf = (targetId: string) =>
  [
    ['target-detail', { targetId }],
    ['status-summary', { targetId }],
    ['problem-groups', { targetId }],
    ['item-explanation', { item: { _tag: 'OfferItem', selection: testSelection }, targetId }],
    ['operation-outcome', { operation: { _tag: 'Configuration', configurationVersion: 1 }, targetId }],
  ] as const satisfies readonly (readonly [string, Schema.Json])[];

const Problem = Schema.Struct({ code: Schema.optionalKey(Schema.String) });
const Verdict = Schema.Struct({ code: Schema.optionalKey(Schema.String), outcome: Schema.optionalKey(Schema.String) });
const answerOf = ({ body, status }: { readonly body: unknown; readonly status: number }) =>
  Schema.decodeUnknownEffect(Problem)(body).pipe(
    Effect.map(({ code }) => (code === undefined ? { status } : { code, status })),
  );

/**
 * The changes a permitted person makes beyond the ones tried above, over the same routes, each accepted or refused by
 * its own rule.
 */
const acceptedChanges = Effect.fnUntraced(function* acceptedChanges(mounted: Mounted) {
  const { manager, tenantId } = yield* mounted.newTenant;
  const targets = yield* seedTargets(mounted, manager);
  const epoch = { expectedActivationEpoch: 1, targetId: targets.feed };
  const at = (expectedConfigurationVersion: number) => ({
    expectedConfigurationVersion,
    targetId: targets.feed,
  });
  const release = { attestationRef: 'ticket-1', targetId: targets.feed };
  const steps = [
    ['request-manual-refresh', epoch, 'REQUESTED'],
    [
      'set-category-mapping',
      { ...at(1), categoryId: '00000000-0000-4000-8000-000000000002', mapping: null },
      'UNCHANGED',
    ],
    ['set-offer-override', { ...at(1), override: null, selection: testSelection }, 'UNCHANGED'],
    ['change-exclusion', { ...at(1), excluded: true, selection: testSelection }, 'UPDATED'],
    ['change-exclusion', { ...at(2), excluded: false, selection: testSelection }, 'UPDATED'],
    ['update-configuration', { ...at(3), displayName: 'Renamed' }, 'UPDATED'],
    ['attest-registration-release', release, 'target_lifecycle_active'],
    ['deactivate-feed', { ...epoch, output: 'HEUREKA' }, 'WITHDRAWN'],
    ['attest-registration-release', release, 'RELEASED'],
    // The released registration is held no more, so the feed cannot come back under it.
    ['activate-feed', { ...epoch, output: 'HEUREKA' }, 'registration_not_held'],
    ['recover-target', { expectedActivationEpoch: 1, targetId: targets.sitemap }, 'REFRESH_REQUESTED'],
  ] as const satisfies readonly (readonly [string, Schema.Json, string])[];
  const answered: (readonly [string, string | undefined])[] = [];
  for (const [action, body] of steps) {
    const answer = yield* mounted.post(manager, action, body);
    const { code, outcome } = yield* Schema.decodeUnknownEffect(Verdict)(answer.body);
    answered.push([action, code ?? outcome]);
  }
  expect(answered).toEqual(steps.map(([action, , verdict]) => [action, verdict]));
  const after = yield* storedState(mounted, tenantId);
  expect(after.map(({ configuration_version, intent_state }) => [intent_state, configuration_version])).toEqual([
    ['WITHDRAWN', 4],
    ['ACTIVE', 1],
  ]);
});

/** Every capability of a change, the same ones `changesOf` sends. */
const CHANGE_CAPABILITIES = [
  'target.create',
  'target.recover',
  'feed.activate',
  'feed.deactivate',
  'manual-refresh.request',
  'refresh-interval.set',
  'category-mapping.set',
  'offer-override.set',
  'exclusion.change',
  'configuration.update',
  'registration-release.attest',
].map((name) => `commerce.channel-publication.${name}`);

/**
 * A person who may propose every change and run none. Needing approval is its own answer, apart from a denial and from
 * an unavailable service, and it changes nothing.
 */
const proposeOnly = Effect.fnUntraced(function* proposeOnly(mounted: Mounted) {
  const tenant = yield* mounted.newTenantGranting([], CHANGE_CAPABILITIES);
  const targets = yield* seedTargets(mounted, tenant.manager);
  const before = yield* storedState(mounted, tenant.tenantId);
  const changes = changesOf(targets, yield* sitemapContextPayload);
  expect(changes).toHaveLength(CHANGE_CAPABILITIES.length);
  for (const [action, body] of changes) {
    const answer = yield* mounted.post(tenant.denied, action, body);
    expect(yield* answerOf(answer), `${action} ${answer.text}`).toEqual({
      code: 'action_approval_required',
      status: 403,
    });
  }
  expect(yield* storedState(mounted, tenant.tenantId)).toEqual(before);
  const effects = yield* mounted.administrator`
    SELECT
      (SELECT count(*) FROM channel_publication.publication_target WHERE tenant_id = ${tenant.tenantId})::int AS targets,
      (SELECT count(*) FROM channel_publication.withdrawal WHERE tenant_id = ${tenant.tenantId})::int AS withdrawals,
      (SELECT count(*) FROM core.action_invocations
        WHERE tenant_id = ${tenant.tenantId} AND status = 'succeeded')::int AS succeeded
  `.pipe(Effect.orDie);
  expect(effects).toEqual([{ succeeded: 0, targets: 2, withdrawals: 0 }]);
});

/**
 * Two operators of one Tenant with different access (#1742, #1746). The one restricted to the feed lists, reads and
 * changes the feed alone; the sitemap answers it exactly as a target that does not exist does.
 */
const restrictedToOneTarget = Effect.fnUntraced(function* restrictedToOneTarget(mounted: Mounted) {
  const { denied, legalEntityId, manager, tenantId } = yield* mounted.newTenant;
  const targets = yield* seedTargets(mounted, manager);
  const reads = ['list-targets', ...diagnosticsOf(targets.feed).map(([name]) => name)];
  yield* mounted.restrictToTargets({
    capabilityKeys: [
      'commerce.channel-publication.feed.activate',
      ...reads.map((name) => `commerce.channel-publication.${name}.read`),
      ...CHANGE_CAPABILITIES.filter((key) => !key.endsWith('.target.create') && !key.endsWith('.feed.activate')),
    ],
    legalEntityId,
    principalId: denied.principalId,
    targetIds: [targets.feed],
    tenantId,
  });
  const list = (body: Schema.Json) =>
    mounted
      .read(denied, 'list-targets', body)
      .pipe(Effect.flatMap((answer) => Schema.decodeUnknownEffect(ListTargetsResponseContract)(answer.body)));
  // The filter is applied before the page is cut: one target, one page, no cursor that counts a hidden one.
  expect(yield* list({ pageSize: 1 })).toEqual({ items: [expect.objectContaining({ targetId: targets.feed })] });
  expect((yield* mounted.read(manager, 'list-targets', {})).text).toContain(targets.sitemap);
  for (const [name, body] of diagnosticsOf(targets.feed)) {
    const answer = yield* mounted.read(denied, name, body);
    expect(answer.status, `${name} ${answer.text}`).toBe(200);
    expect(answer.text).not.toContain(targets.sitemap);
  }
  const unknown = yield* uuid;
  for (const hidden of [targets.sitemap, unknown]) {
    for (const [name, body] of diagnosticsOf(hidden)) {
      const answer = yield* mounted.read(denied, name, body);
      expect(answer.status, `${name} ${answer.text}`).toBe(403);
      expect(answer.text).not.toContain(hidden);
    }
  }
  const before = yield* storedState(mounted, tenantId);
  for (const [action, body] of changesOf({ feed: targets.sitemap, sitemap: targets.sitemap }, {})) {
    if (action !== 'create-target') {
      const answer = yield* mounted.post(denied, action, body);
      expect(yield* answerOf(answer), `${action} ${answer.text}`).toEqual({
        code: 'action_permission_denied',
        status: 403,
      });
    }
  }
  expect(yield* storedState(mounted, tenantId)).toEqual(before);
  const interval = { expectedScheduleVersion: 1, intervalSeconds: 3600, targetId: targets.feed };
  const own = yield* mounted.post(denied, 'set-refresh-interval', interval);
  expect(own.status, own.text).toBe(200);
});

const Refusal = Schema.Struct({ code: Schema.String, retryable: Schema.Boolean });

/**
 * A permission that cannot be decided, because the authorization service does not answer. That is its own answer, apart
 * from a denial: the same person who may run every change is told to try again, and nothing changes.
 */
const permissionUnavailable = Effect.fnUntraced(function* permissionUnavailable(mounted: Mounted) {
  const { manager, tenantId } = yield* mounted.newTenant;
  const targets = yield* seedTargets(mounted, manager);
  const before = yield* storedState(mounted, tenantId);
  const cut = yield* mounted.withoutAuthorization;
  const changes = changesOf(targets, yield* sitemapContextPayload);
  for (const [action, body] of changes) {
    const answer = yield* cut.post(manager, action, body);
    expect(answer.status, `${action} ${answer.text}`).toBe(503);
    expect(yield* Schema.decodeUnknownEffect(Refusal)(answer.body), `${action} ${answer.text}`).toEqual({
      code: 'action_permission_check_failed',
      retryable: true,
    });
  }
  for (const [name, body] of diagnosticsOf(targets.feed)) {
    const answer = yield* cut.read(manager, name, body);
    expect(answer.status, `${name} ${answer.text}`).toBe(503);
    expect(answer.text).not.toContain(targets.feed);
  }
  expect(yield* storedState(mounted, tenantId)).toEqual(before);
  const effects = yield* mounted.administrator`
    SELECT
      (SELECT count(*) FROM channel_publication.publication_target WHERE tenant_id = ${tenantId})::int AS targets,
      (SELECT count(*) FROM channel_publication.withdrawal WHERE tenant_id = ${tenantId})::int AS withdrawals,
      (SELECT count(*) FROM core.action_invocations
        WHERE tenant_id = ${tenantId} AND status = 'succeeded')::int AS succeeded
  `.pipe(Effect.orDie);
  expect(effects).toEqual([{ succeeded: 0, targets: 2, withdrawals: 0 }]);
  // The assembly that reaches the service still runs the same change for the same person.
  const interval = { expectedScheduleVersion: 1, intervalSeconds: 3600, targetId: targets.feed };
  const decided = yield* mounted.post(manager, 'set-refresh-interval', interval);
  expect(decided.status, decided.text).toBe(200);
});

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer);

it.layer(services, { excludeTestServices: true })('Channel Publication operator authorization', (suite) => {
  suite.effect(
    'Reads and changes need their own Current permission in the target Tenant',
    () =>
      Effect.scoped(
        Effect.gen(function* verifyOperatorAuthorization() {
          const mounted = yield* mountChannelPublication(makeChannelPublicationApiRuntime);
          const tenant = yield* mounted.newTenant;
          const other = yield* mounted.newTenant;
          const targets = yield* seedTargets(mounted, tenant.manager);
          const before = yield* storedState(mounted, tenant.tenantId);
          expect(before).toHaveLength(2);

          // The Read permission reads and changes nothing.
          const listed = yield* mounted.read(tenant.reader, 'list-targets', {});
          expect(listed.status, listed.text).toBe(200);
          expect(listed.text).toContain(targets.feed);
          for (const [name, body] of diagnosticsOf(targets.feed)) {
            const answer = yield* mounted.read(tenant.reader, name, body);
            expect(answer.status, `${name} ${answer.text}`).toBe(200);
          }
          const changes = changesOf(targets, yield* sitemapContextPayload);
          for (const [action, body] of changes) {
            const answer = yield* mounted.post(tenant.reader, action, body);
            expect(yield* answerOf(answer), `${action} ${answer.text}`).toEqual({
              code: 'action_permission_denied',
              status: 403,
            });
          }
          expect(yield* storedState(mounted, tenant.tenantId)).toEqual(before);

          // A person with every operator permission is not the workload an internal Action admits.
          const internal = [
            ['issue-revision', { revisionId: yield* uuid }],
            ['withdraw-target', { activationEpoch: 1, targetId: targets.feed }],
            ['admit-scheduled-refresh', { targetId: targets.feed }],
            [
              'record-invalidation',
              {
                observedAt: '2026-12-12T00:00:00.000Z',
                owner: 'CONTENT',
                reason: 'OWNER_SIGNAL',
                signalKey: 'signal-1',
                storefrontApplicationId: yield* uuid,
              },
            ],
          ] as const satisfies readonly (readonly [string, Schema.Json])[];
          for (const [action, body] of internal) {
            const answer = yield* mounted.post(tenant.manager, action, body);
            expect(yield* answerOf(answer), `${action} ${answer.text}`).toEqual({
              code: 'action_permission_denied',
              status: 403,
            });
          }
          expect(yield* storedState(mounted, tenant.tenantId)).toEqual(before);

          // No role: every Read is refused, and says nothing about the target.
          const reads = [['list-targets', {}], ...diagnosticsOf(targets.feed)] as const;
          for (const [name, body] of reads) {
            const answer = yield* mounted.read(tenant.denied, name, body);
            expect(answer.status, `${name} ${answer.text}`).toBe(403);
            expect(answer.text).not.toContain(targets.feed);
          }

          // One Read capability and one change capability reach those two operations and no other.
          const held = new Set(['status-summary', 'request-manual-refresh']);
          const narrow = yield* mounted.newTenantGranting([
            'commerce.channel-publication.status-summary.read',
            'commerce.channel-publication.manual-refresh.request',
          ]);
          const own = yield* seedTargets(mounted, narrow.manager);
          for (const [name, body] of [['list-targets', {}], ...diagnosticsOf(own.feed)] as const) {
            const answer = yield* mounted.read(narrow.denied, name, body);
            expect(answer.status, `${name} ${answer.text}`).toBe(held.has(name) ? 200 : 403);
          }
          for (const [action, body] of changesOf(own, yield* sitemapContextPayload)) {
            const answer = yield* mounted.post(narrow.denied, action, body);
            expect(answer.status, `${action} ${answer.text}`).toBe(held.has(action) ? 200 : 403);
          }

          yield* proposeOnly(mounted);
          yield* restrictedToOneTarget(mounted);

          // Every permission of another Tenant reaches nothing here, and learns nothing.
          const foreignList = yield* mounted.read(other.manager, 'list-targets', {});
          expect(foreignList.status, foreignList.text).toBe(200);
          expect(foreignList.text).not.toContain(targets.feed);
          for (const [name, body] of diagnosticsOf(targets.feed)) {
            const answer = yield* mounted.read(other.manager, name, body);
            expect(answer.status, `${name} ${answer.text}`).toBe(404);
          }
          for (const [action, body] of changes.filter(([name]) => name !== 'create-target')) {
            const answer = yield* mounted.post(other.manager, action, body);
            expect(answer.status, `${action} ${answer.text}`).toBe(404);
            expect(answer.text).not.toContain(tenant.tenantId);
          }
          expect(yield* storedState(mounted, tenant.tenantId)).toEqual(before);

          // An owner that cannot be asked stops an authorized change: nothing is created.
          const created = yield* mounted.post(tenant.manager, 'create-target', yield* sitemapContextPayload);
          expect(created.status, created.text).toBe(503);
          expect(yield* storedState(mounted, tenant.tenantId)).toEqual(before);

          // The accepted change happens once; a repeat and a stale view change nothing.
          const interval = { expectedScheduleVersion: 1, intervalSeconds: 3600, targetId: targets.feed };
          const key = yield* uuid;
          const accepted = yield* mounted.post(tenant.manager, 'set-refresh-interval', interval, key);
          expect(accepted.status, accepted.text).toBe(200);
          const repeated = yield* mounted.post(tenant.manager, 'set-refresh-interval', interval, key);
          // Core answers the same key with the stored result and runs the Action no second time.
          expect([repeated.status, repeated.body]).toEqual([200, accepted.body]);
          const stale = yield* mounted.post(tenant.manager, 'set-refresh-interval', interval);
          expect(yield* answerOf(stale)).toEqual({ code: 'refresh_schedule_version_conflict', status: 409 });

          // These operations belong to the Tenant: a selected company neither blocks them nor widens them.
          const inCompany = { ...tenant.manager, legalEntityId: tenant.legalEntityId };
          const companyRead = yield* mounted.read(inCompany, 'status-summary', { targetId: targets.feed });
          expect(companyRead.status, companyRead.text).toBe(200);
          const companyChange = yield* mounted.post(inCompany, 'set-refresh-interval', {
            ...interval,
            expectedScheduleVersion: 2,
            intervalSeconds: 7200,
          });
          expect(companyChange.status, companyChange.text).toBe(200);

          // A sitemap has no operator disable, whatever output the caller declares.
          const declared = { expectedActivationEpoch: 1, output: 'SITEMAP', targetId: targets.sitemap };
          const refused = yield* mounted.post(tenant.manager, 'deactivate-feed', declared);
          expect(yield* answerOf(refused)).toEqual({ code: 'action_policy_denied', status: 422 });
          const disguised = yield* mounted.post(tenant.manager, 'deactivate-feed', {
            ...declared,
            output: 'HEUREKA',
          });
          expect(yield* answerOf(disguised)).toEqual({ code: 'target_is_not_a_feed', status: 422 });

          // Withdrawal names the human who asked, and a suspended module takes no change.
          const withdrawal = { expectedActivationEpoch: 1, output: 'HEUREKA', targetId: targets.feed };
          // The same caller reads everything while the module is active and nothing while it is suspended. A refused
          // Read names no code, so the pair is what tells the gate apart from a missing permission.
          const beforeSuspension = yield* storedState(mounted, tenant.tenantId);
          const readStatuses = Effect.forEach(
            reads,
            ([name, body]) =>
              mounted.read(tenant.manager, name, body).pipe(Effect.map(({ status }) => [name, status] as const)),
            { concurrency: 1 },
          );
          expect(yield* readStatuses).toEqual(reads.map(([name]) => [name, 200]));
          yield* mounted.setModuleState(tenant.tenantId, 'suspended');
          expect(yield* readStatuses).toEqual(reads.map(([name]) => [name, 403]));
          for (const [action, body] of [...changes, ['deactivate-feed', withdrawal] as const]) {
            const answer = yield* mounted.post(tenant.manager, action, body);
            expect(yield* answerOf(answer), `${action} ${answer.text}`).toEqual({
              code: 'module_state_denied',
              status: 403,
            });
          }
          expect(yield* storedState(mounted, tenant.tenantId)).toEqual(beforeSuspension);
          yield* mounted.setModuleState(tenant.tenantId, 'active');
          const withdrawn = yield* mounted.post(tenant.manager, 'deactivate-feed', withdrawal);
          expect(withdrawn.status, withdrawn.text).toBe(200);
          expect(withdrawn.body).toMatchObject({ outcome: 'WITHDRAWN' });
          const actors = yield* mounted.administrator`
            SELECT requested_by_principal_id::text AS principal FROM channel_publication.withdrawal
             WHERE tenant_id = ${tenant.tenantId} AND target_id = ${targets.feed}
          `.pipe(Effect.orDie);
          expect(actors).toEqual([{ principal: tenant.manager.principalId }]);

          // A withdrawn feed is not revived by an owner nobody can ask.
          const reactivated = yield* mounted.post(tenant.manager, 'activate-feed', withdrawal);
          expect(reactivated.status, reactivated.text).toBe(503);
          const after = yield* storedState(mounted, tenant.tenantId);
          expect(after.map(({ activation_epoch, intent_state }) => [intent_state, activation_epoch])).toEqual([
            ['WITHDRAWN', 1],
            ['ACTIVE', 1],
          ]);
          yield* acceptedChanges(mounted);
          yield* permissionUnavailable(mounted);
        }),
      ),
    { timeout: 120_000 },
  );
});
