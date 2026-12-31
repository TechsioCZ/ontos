import { findPostgresFailure } from '@app/core-runtime';
import { RecordKeySchema } from '@app/core-runtime/access/ids';
import type { ListAccessPredicate } from '@app/core-runtime/access/decision/list-access';
import { eq } from 'drizzle-orm';
import { Layer, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import type { MessageHistoryListRequest } from '../../shared/apis/message-history-list.ts';
import { messageHistoryDetailRead } from '../../src/api/message-history-detail.read.ts';
import { messageHistoryListRead } from '../../src/api/message-history-list.read.ts';
import {
  MESSAGE_HISTORY_MAX_PAGE_SIZE,
  MESSAGE_HISTORY_MAX_SCAN_PAGES,
  MessageHistoryCursorSchema,
} from '../../shared/message-history-read.ts';
import type { MessageHistoryListResultSchema } from '../../shared/message-history-read.ts';
import {
  attemptRetryLinks,
  communicationDecisions,
  communicationRequests,
  deliveryAttemptBindings,
  deliveryAttemptCalls,
  deliveryAttempts,
  intentHandoffStops,
  intentResendLinks,
  messageIntents,
  providerObservationConflicts,
  providerObservations,
} from '../../src/database/schema.ts';
import { profileRef } from '../unit/support/recipient-fixtures.ts';
import { messageHistoryReadService } from '../../src/services/message-history-read.service.ts';
import { accessReads, nativeRuntimeClient, operationalScopeOf, visibilityDouble } from '../support/access-reads.ts';
import type { AccessReadOptions } from '../support/access-reads.ts';
import { decideOne, ingest, minutesFromNow, step, targetOf } from '../support/history-world.ts';
import { communicationRequest, handoffDouble, originalRecipient } from '../support/intake-fixtures.ts';
import type { RequestInput } from '../support/intake-fixtures.ts';
import { decided, intakeWorld } from '../support/intake-world.ts';
import {
  answers as providerAnswers,
  attemptsOf,
  recoverableType,
  reconcileOnly,
  resolutionsOf,
  stepWith,
} from '../support/recovery-world.ts';
import { privacyAllowed, privacyIndeterminate, privacyNotAllowed } from '../unit/support/privacy-fixtures.ts';
import { makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import { compositionSnapshot } from '../support/production-composition.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1409] The public history Reads through Core's REAL Read lifecycle over REAL owner SQL on native PostgreSQL as the runtime
 * role. The access gate is a SCRIPT (not SpiceDB) and the source-owner visibility, the Messaging Adapter and the step 22
 * evidence are labelled doubles: this proves the lifecycle, the exact-scope queries, the projection and that nothing is
 * deleted or rewritten, NEVER an authorization graph, a provider delivery or a published document.
 */

const LIST = 'communications.core.message-history.list';
const LIST_MASK = 'communications.core.message-history-recipient-mask.list';
const READ = 'communications.core.message-history.read';
const READ_MASK = 'communications.core.message-history-recipient-mask.read';
const READ_CORRELATION = 'communications.core.message-history-provider-correlation.read';
const allowed = { [LIST]: 'allowed', [LIST_MASK]: 'allowed', [READ]: 'allowed', [READ_MASK]: 'allowed' } as const;
const LEGAL_ENTITY_ONE = 'a1111111-1111-4111-8111-111111111111';
const LEGAL_ENTITY_TWO = 'a2222222-2222-4222-8222-222222222222';
const RECIPIENTS = ['customer-1', 'customer-2'] as const;
const NOT_AN_INTENT = MessageIntentIdSchema.make('00000000-0000-4000-8000-00000000dead');
const visibleToAll = () => visibilityDouble(() => 'VISIBLE');
const encodeCursor = Schema.encodeSync(MessageHistoryCursorSchema);
const isTagged = Schema.is(Schema.Struct({ _tag: Schema.String }));

const setup = Effect.fn('HistoryAccessTest.setup')(function* setupWorld() {
  const client = yield* nativeRuntimeClient;
  const database = yield* makeRuntimeDatabase();
  const world = yield* intakeWorld(database, { recipients: RECIPIENTS });
  return { client, world };
});
type World = Effect.Success<ReturnType<typeof setup>>['world'];
type Client = Effect.Success<ReturnType<typeof setup>>['client'];
type Page = typeof MessageHistoryListResultSchema.Type;

interface ScopeOf {
  readonly counterpartyId?: string;
  readonly legalEntityId?: string;
  readonly occurrenceId: string;
  readonly profileId?: string;
  readonly recipient?: string;
}

/** The request under construction: the dimensions this scenario names, added only when it names them. */
interface RequestDraft {
  bindings: RequestInput['bindings'];
  counterpartyId?: string;
  legalEntityId?: string;
  occurrenceId: string;
  profileId?: string;
  tenantId: string;
}

/** Submits one request of an exact scope and returns the identities of its decided intents. */
const submit = Effect.fn('HistoryAccessTest.submit')(function* submitRequest(world: World, input: ScopeOf) {
  const request: RequestDraft = {
    bindings: [originalRecipient(input.recipient ?? 'customer-1')],
    occurrenceId: input.occurrenceId,
    tenantId: world.tenantId,
  };
  if (input.legalEntityId !== undefined) {
    request.legalEntityId = input.legalEntityId;
  }
  if (input.profileId !== undefined) {
    request.profileId = input.profileId;
  }
  if (input.counterpartyId !== undefined) {
    request.counterpartyId = input.counterpartyId;
  }
  const run = yield* world.runner.submit(
    world.tenantId,
    communicationRequest(request),
    '00000000-0000-4000-8000-0000000000a9',
    'fixture.source',
    input.legalEntityId,
  );
  const result = decided(run);
  return result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents.map(({ intentId }) => intentId) : [];
});

/** The one intent a request of this scope decided, or a defect of the test. */
const submitOne = Effect.fn('HistoryAccessTest.submitOne')(function* submitSingle(world: World, input: ScopeOf) {
  const [intentId] = yield* submit(world, input);
  return yield* Option.match(Option.fromNullishOr(intentId), {
    onNone: () => Effect.die(`the request ${input.occurrenceId} decided no intent`),
    onSome: (found) => Effect.succeed(found),
  });
});

/** The Reads as deployed: under the active composition, so their call to Core's delivery state resolves (#1660, #1672). */
const readsOf = (client: Client, world: World, options: Partial<AccessReadOptions> = {}) =>
  compositionSnapshot().pipe(
    Effect.flatMap((composition) =>
      accessReads(client, { access: allowed, composition, tenantId: world.tenantId, ...options }),
    ),
  );

/** The tag of the typed failure of a Read: what the caller is told, never what the store holds. */
const failureOf = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((failure) => (isTagged(failure) ? failure._tag : 'untagged')),
  );

/** Order each tenant snapshot by unique keys so a different scan order cannot look like a write. */
const historyRows = (world: World) =>
  world.database.inTenant(world.tenantId, (tx) =>
    Effect.all(
      {
        attempts: tx.select().from(deliveryAttempts).orderBy(deliveryAttempts.attemptId),
        bindings: tx.select().from(deliveryAttemptBindings).orderBy(deliveryAttemptBindings.attemptId),
        calls: tx.select().from(deliveryAttemptCalls).orderBy(deliveryAttemptCalls.attemptId),
        conflicts: tx.select().from(providerObservationConflicts).orderBy(providerObservationConflicts.conflictId),
        decisions: tx.select().from(communicationDecisions).orderBy(communicationDecisions.decisionId),
        intents: tx.select().from(messageIntents).orderBy(messageIntents.intentId),
        observations: tx.select().from(providerObservations).orderBy(providerObservations.observationId),
        requests: tx.select().from(communicationRequests).orderBy(communicationRequests.requestId),
        resends: tx.select().from(intentResendLinks).orderBy(intentResendLinks.resendIntentId),
        retries: tx.select().from(attemptRetryLinks).orderBy(attemptRetryLinks.attemptId),
        stops: tx
          .select()
          .from(intentHandoffStops)
          .orderBy(intentHandoffStops.intentId, intentHandoffStops.evaluationSeq),
      },
      { concurrency: 1 },
    ),
  );

const idsOf = (page: Page) => page.items.map(({ intentId }) => intentId);
const cursorOf = (page: Page) =>
  Option.match(Option.fromNullishOr(page.nextCursor), {
    onNone: () => Effect.die('the page has no next cursor'),
    onSome: (cursor) => Effect.succeed(encodeCursor(cursor)),
  });

const sqlStateOf = (failure: Parameters<typeof findPostgresFailure>[0]) =>
  Option.match(findPostgresFailure(failure), { onNone: () => 'none', onSome: ({ code }) => code });

const ADDRESS_LIKE = /[\w.+-]@[a-z\d-]+\.[a-z]|https?:\/\/|<\/?[a-z][^>]*>|token|password|\botp\b/iu;

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'The public history Reads over native PostgreSQL (#1409)',
  (suite) => {
    suite.effect(
      '[S01 AC-01] an authorized worker reads the real, safe metadata of a message, list and detail, and nothing else',
      () =>
        Effect.gen(function* authorizedWorker() {
          const { client, world } = yield* setup();
          const { intentId } = yield* decideOne(world);
          yield* step(world, handoffDouble(), intentId);
          const [attempt] = yield* world.read((tx) => tx.select().from(deliveryAttempts));
          yield* ingest(
            world,
            step22Double.delivered(targetOf(world, intentId, attempt?.attemptId ?? ''), {
              key: 'evt-delivered-1',
              observedAt: yield* minutesFromNow(1),
            }),
          );
          const reads = yield* readsOf(client, world);
          const visibility = visibleToAll();
          const page = yield* reads.list().pipe(Effect.provideContext(visibility.context));
          expect(page.items).toHaveLength(1);
          expect(page.nextCursor).toBeUndefined();
          const [item] = page.items;
          expect(item).toMatchObject({
            headline: { attention: 'NO_FAILURE', deliveryProven: true, status: 'DELIVERED' },
            intentId,
            recipient: { channel: 'email', role: 'original-recipient' },
            template: { language: 'cs', notice: 'TEMPLATE_PREVIEW_NOT_EXACT_SENT_EMAIL', revisionNumber: 1 },
          });
          expect(item?.recipient.endpointMask).toBeDefined();
          const detail = yield* reads.detail({ intentId }).pipe(Effect.provideContext(visibility.context));
          expect(detail.message).toEqual(item);
          expect(detail.timeline.map(({ kind }) => kind)).toEqual(
            expect.arrayContaining(['INTENT_PREPARED', 'ATTEMPT_PREPARED', 'SUBMISSION_ANSWERED', 'PROVIDER_OBSERVED']),
          );
          // a tenant-level history has no narrower source scope: no owner was asked
          expect(visibility.asked).toEqual([]);
          for (const text of [JSON.stringify(page), JSON.stringify(detail)]) {
            expect(text).not.toMatch(ADDRESS_LIKE);
            expect(text).not.toMatch(/"(?:body|subject|html|text|content|payload|url|link)"/u);
          }
          // per history Read: one insert of its own row with the call evidence of its call to Core's delivery state, and the row
          // of Core's own Read that answered it (#1660, #1672)
          expect(reads.harness.snapshot().evidenceWrites).toBe(4);
        }),
    );

    suite.effect(
      "[AD-5 T3-27] a drop by the provider's suppression list after the send is stored and read as a drop, naming no cause",
      () =>
        Effect.gen(function* suppressionListDrop() {
          const { client, world } = yield* setup();
          const { intentId } = yield* decideOne(world);
          yield* step(world, handoffDouble(), intentId);
          const [attempt] = yield* world.read((tx) => tx.select().from(deliveryAttempts));
          yield* ingest(
            world,
            step22Double.droppedBySuppressionList(targetOf(world, intentId, attempt?.attemptId ?? ''), {
              key: 'evt-suppressed-1',
              observedAt: yield* minutesFromNow(1),
            }),
          );
          const [stored] = yield* world.read((tx) => tx.select().from(providerObservations));
          expect(stored?.evidence).toEqual({
            basis: 'PROVIDER_EVENT',
            failureClass: 'DROPPED_BY_PROVIDER',
            kind: 'DELIVERY_FAILED',
          });
          const reads = yield* readsOf(client, world, { access: { ...allowed, [READ_CORRELATION]: 'allowed' } });
          const detail = yield* reads.detail({ intentId }).pipe(Effect.provideContext(visibleToAll().context));
          expect(detail.message.headline.reasonCodes).toEqual(['DROPPED_BY_PROVIDER']);
          expect(detail.message.providerCorrelation?.[0]?.lastObservation).toMatchObject({
            failureClass: 'DROPPED_BY_PROVIDER',
          });
          expect(detail.message.providerCorrelation?.[0]?.lastObservation).not.toHaveProperty('dropCause');
          expect(detail.timeline.find(({ kind }) => kind === 'PROVIDER_OBSERVED')?.reasonCodes).toEqual([
            'DROPPED_BY_PROVIDER',
          ]);
        }),
    );

    suite.effect(
      '[AC-01] pages by a stable cursor under ONE technical cap: no gap, no duplicate, new messages do not shift a page',
      () =>
        Effect.gen(function* paging() {
          const { client, world } = yield* setup();
          yield* Effect.forEach(['o1', 'o2', 'o3', 'o4', 'o5'], (occurrenceId) => submitOne(world, { occurrenceId }), {
            concurrency: 1,
          });
          // the order the store itself defines: newest first, the intent identity as the explicit tie-break
          const stored = yield* historyRows(world);
          const expectedOrder = stored.intents
            .toSorted(
              (left, right) =>
                right.createdAt.getTime() - left.createdAt.getTime() || right.intentId.localeCompare(left.intentId),
            )
            .map(({ intentId }) => intentId);
          const reads = yield* readsOf(client, world);
          const visibility = visibleToAll();
          const first = yield* reads.list({ limit: 2 }).pipe(Effect.provideContext(visibility.context));
          expect(first.items).toHaveLength(2);
          // a newer message arrives between the pages: the cursor is a position, so the next page is not shifted by it
          yield* submitOne(world, { occurrenceId: 'o6' });
          const second = yield* reads
            .list({ cursor: yield* cursorOf(first), limit: 2 })
            .pipe(Effect.provideContext(visibility.context));
          const third = yield* reads
            .list({ cursor: yield* cursorOf(second), limit: 2 })
            .pipe(Effect.provideContext(visibility.context));
          const seen = [...idsOf(first), ...idsOf(second), ...idsOf(third)];
          expect(new Set(seen).size).toBe(seen.length);
          // the five original messages come back in the store's order, without the one that arrived between the pages
          expect(seen).toEqual(expectedOrder);
          expect(third.nextCursor).toBeUndefined();
          // a limit above the cap is refused at decoding, never silently clamped
          const tag = yield* failureOf(
            reads.list({ limit: MESSAGE_HISTORY_MAX_PAGE_SIZE + 1 }).pipe(Effect.provideContext(visibility.context)),
          );
          expect(tag).toBe('ReadInputValidationError');
        }),
    );

    suite.effect(
      '[S05 AC-02] a revoked permission denies the NEXT read at the gate and leaves every history row untouched',
      () =>
        Effect.gen(function* revoked() {
          const { client, world } = yield* setup();
          const { intentId } = yield* decideOne(world);
          const before = JSON.stringify(yield* historyRows(world));
          const visibility = visibleToAll();
          const granted = yield* readsOf(client, world);
          const read = yield* granted.detail({ intentId }).pipe(Effect.provideContext(visibility.context));
          expect(read.message.intentId).toBe(intentId);
          const revokedReads = yield* readsOf(client, world, { access: 'denied' });
          expect(yield* failureOf(revokedReads.list().pipe(Effect.provideContext(visibility.context)))).toBe(
            'ReadPermissionDenied',
          );
          expect(
            yield* failureOf(revokedReads.detail({ intentId }).pipe(Effect.provideContext(visibility.context))),
          ).toBe('ReadPermissionDenied');
          // refusing a read is not deleting: the handler never ran, and the history is byte for byte what it was
          expect(revokedReads.ownerStatements()).toBe(0);
          expect(JSON.stringify(yield* historyRows(world))).toBe(before);
        }),
    );

    suite.effect(
      '[S07 AC-07] an authorization that cannot be evaluated is an unavailable Read: no data, no empty success, no fallback',
      () =>
        Effect.gen(function* authorizationUnavailable() {
          const { client, world } = yield* setup();
          const { intentId } = yield* decideOne(world);
          const visibility = visibleToAll();
          const unavailable = yield* readsOf(client, world, { access: 'unavailable' });
          expect(yield* failureOf(unavailable.list().pipe(Effect.provideContext(visibility.context)))).toBe(
            'ReadPermissionUnavailable',
          );
          expect(
            yield* failureOf(unavailable.detail({ intentId }).pipe(Effect.provideContext(visibility.context))),
          ).toBe('ReadPermissionUnavailable');
          // a grant that still needs an approval is not a grant to read
          const proposed = yield* readsOf(client, world, { access: 'needs_approval' });
          expect(yield* failureOf(proposed.list().pipe(Effect.provideContext(visibility.context)))).toBe(
            'ReadPermissionDenied',
          );
          expect(unavailable.ownerStatements() + proposed.ownerStatements()).toBe(0);
          // each capability is its own question: the detail permission does not read the list, and the list permission
          // does not read a detail (nothing is implied between the keys)
          const detailOnly = yield* readsOf(client, world, { access: { [READ]: 'allowed' } });
          expect(yield* failureOf(detailOnly.list().pipe(Effect.provideContext(visibility.context)))).toBe(
            'ReadPermissionDenied',
          );
          const listOnly = yield* readsOf(client, world, { access: { [LIST]: 'allowed' } });
          expect(yield* failureOf(listOnly.detail({ intentId }).pipe(Effect.provideContext(visibility.context)))).toBe(
            'ReadPermissionDenied',
          );
        }),
    );

    suite.effect(
      '[S06 AC-03] another Tenant sees nothing of this one, list or detail, and cannot probe an identity',
      () =>
        Effect.gen(function* otherTenant() {
          const { client, world } = yield* setup();
          const { intentId } = yield* decideOne(world);
          const otherWorld = yield* intakeWorld(world.database, { recipients: RECIPIENTS });
          yield* submit(otherWorld, { occurrenceId: 'other-1' });
          const visibility = visibleToAll();
          const theirs = yield* readsOf(client, otherWorld);
          const page = yield* theirs.list().pipe(Effect.provideContext(visibility.context));
          expect(page.items).toHaveLength(1);
          expect(idsOf(page)).not.toContain(intentId);
          // an identity of another Tenant is the same answer as an identity that does not exist
          expect(yield* failureOf(theirs.detail({ intentId }).pipe(Effect.provideContext(visibility.context)))).toBe(
            'ReadHandlerNotFound',
          );
          expect(
            yield* failureOf(
              theirs.detail({ intentId: NOT_AN_INTENT }).pipe(Effect.provideContext(visibility.context)),
            ),
          ).toBe('ReadHandlerNotFound');
        }),
    );

    suite.effect(
      '[AC-03] the scope is EXACT: a Legal Entity sees only its own history, the Tenant context only Tenant-level history',
      () =>
        Effect.gen(function* exactScope() {
          const { client, world } = yield* setup();
          const tenantLevel = yield* submitOne(world, { occurrenceId: 'tenant-level' });
          const entityOne = yield* submitOne(world, { legalEntityId: LEGAL_ENTITY_ONE, occurrenceId: 'le-one' });
          const entityTwo = yield* submitOne(world, { legalEntityId: LEGAL_ENTITY_TWO, occurrenceId: 'le-two' });
          const visibility = visibleToAll();
          const asEntityOne = yield* readsOf(client, world, { legalEntityId: LEGAL_ENTITY_ONE });
          expect(idsOf(yield* asEntityOne.list().pipe(Effect.provideContext(visibility.context)))).toEqual([entityOne]);
          const asTenant = yield* readsOf(client, world);
          expect(idsOf(yield* asTenant.list().pipe(Effect.provideContext(visibility.context)))).toEqual([tenantLevel]);
          // a detail of another scope is "not found", never a global fallback to the Tenant or to another Legal Entity
          for (const [reads, intentId] of [
            [asEntityOne, entityTwo],
            [asEntityOne, tenantLevel],
            [asTenant, entityOne],
          ] as const) {
            expect(yield* failureOf(reads.detail({ intentId }).pipe(Effect.provideContext(visibility.context)))).toBe(
              'ReadHandlerNotFound',
            );
          }
        }),
    );

    suite.effect(
      '[S04 AC-03] with ONLY the capabilities the Reads declare granted, both Reads succeed and return references only',
      () =>
        Effect.gen(function* noSourceAccess() {
          const { client, world } = yield* setup();
          const scoped = yield* submitOne(world, {
            counterpartyId: 'counterparty-1',
            legalEntityId: LEGAL_ENTITY_ONE,
            occurrenceId: 'order-1',
          });
          // the capabilities the two Reads DECLARE, read from their descriptors; the script grants exactly these and denies
          // every other key by default, so a Read that needed an Order, a Party, a Counterparty or a document capability
          // would be refused and this test would fail
          const declared = [messageHistoryListRead, messageHistoryDetailRead].flatMap(({ descriptor }) => [
            descriptor.accessDeclaration?.key ?? '',
            ...(descriptor.accessFieldGroups?.map(({ key }) => key) ?? []),
          ]);
          // the two Reads' own declarations and field groups (template use and the provider correlation added one group each)
          expect(declared).toHaveLength(6);
          expect(declared.every((key) => key.startsWith('communications.core.'))).toBe(true);
          const access = Object.fromEntries(declared.map((key) => [key, 'allowed' as const]));
          const reads = yield* readsOf(client, world, { access, legalEntityId: LEGAL_ENTITY_ONE });
          const visibility = visibleToAll();
          const page = yield* reads
            .list({ scope: { counterpartyRef: profileRef('counterparty-1') } })
            .pipe(Effect.provideContext(visibility.context));
          expect(page.items).toHaveLength(1);
          const detail = yield* reads.detail({ intentId: scoped }).pipe(Effect.provideContext(visibility.context));
          const [item] = page.items;
          // the source is only a reference: no Order, Counterparty, Party or document field exists in the result
          expect(item?.source.scope.counterpartyRef).toMatchObject({ resourceId: 'counterparty-1' });
          // `documents` and `links` are the references the message carries (#1409): Media Asset and approved link references, never a URL or bytes
          // and what Core's Outbox does with the message (#1660, #1672): Core answered with no grant of its own, in a selected
          // company, and holds no delivery of this one
          expect(item?.coreDeliveries).toEqual([]);
          expect(detail.message.coreDeliveries).toEqual([]);
          const allowedKeys = new Set([
            'coreDeliveries',
            'decidedAt',
            'documents',
            'headline',
            'intentId',
            'lastEventAt',
            'links',
            'providerCorrelation',
            'recipient',
            'requestId',
            'slotKey',
            'source',
            'template',
            'templateUse',
            'type',
          ]);
          expect(Object.keys(item ?? {}).filter((key) => !allowedKeys.has(key))).toEqual([]);
          expect(Object.keys(detail.message).filter((key) => !allowedKeys.has(key))).toEqual([]);
        }),
    );

    suite.effect(
      '[AC-03 ACC-02] a source-scoped LIST needs the source owner: not visible is not found, an outage is unavailable, never empty',
      () =>
        Effect.gen(function* sourceVisibility() {
          const { client, world } = yield* setup();
          const scoped = yield* submitOne(world, { counterpartyId: 'counterparty-1', occurrenceId: 'scoped-1' });
          const reads = yield* readsOf(client, world);
          const selection = { scope: { counterpartyRef: profileRef('counterparty-1') } };
          const visible = visibilityDouble(() => 'VISIBLE');
          expect((yield* reads.list(selection).pipe(Effect.provideContext(visible.context))).items).toHaveLength(1);
          expect(visible.asked).toHaveLength(1);
          expect(visible.asked[0]?.scope.counterpartyRef?.resourceId).toBe('counterparty-1');
          const hidden = visibilityDouble(() => 'NOT_VISIBLE');
          expect(yield* failureOf(reads.list(selection).pipe(Effect.provideContext(hidden.context)))).toBe(
            'ReadHandlerNotFound',
          );
          expect(yield* failureOf(reads.detail({ intentId: scoped }).pipe(Effect.provideContext(hidden.context)))).toBe(
            'ReadHandlerNotFound',
          );
          // a transient outage is a retryable unavailable Read; the caller named the scope, so it says nothing about a message
          const outage = visibilityDouble(() => 'UNAVAILABLE');
          expect(yield* failureOf(reads.list(selection).pipe(Effect.provideContext(outage.context)))).toBe(
            'ReadHandlerUnavailable',
          );
          // no source owner is composed at all: no retry can ever succeed, so it is NOT told as a retryable outage
          const notComposed = visibilityDouble(() => 'NOT_COMPOSED');
          const structural = yield* failureOf(reads.list(selection).pipe(Effect.provideContext(notComposed.context)));
          expect(structural).toBe('ReadHandlerExecutionError');
          expect(structural).not.toBe('ReadHandlerUnavailable');
          // the history of the SAME occurrence in the tenant-level scope is another scope: it is not here
          expect((yield* reads.list().pipe(Effect.provideContext(outage.context))).items).toEqual([]);
        }),
    );

    suite.effect(
      '[#1660 #1672] a source-scoped backlog that asks Core page by page asks the source owner once per request, not per page',
      () =>
        Effect.gen(function* oneVerdict() {
          const { client, world } = yield* setup();
          for (const occurrenceId of ['scoped-1', 'scoped-2', 'scoped-3']) {
            yield* submitOne(world, { counterpartyId: 'counterparty-1', occurrenceId });
          }
          const reads = yield* readsOf(client, world);
          const scope = { counterpartyRef: profileRef('counterparty-1') };
          // three messages in progress and none stuck in Core: a page of one scans all three, each in its own transaction
          const owner = visibilityDouble(() => 'VISIBLE');
          const stuck = yield* reads
            .list({ attention: ['NEEDS_REEVALUATION'], limit: 1, scope })
            .pipe(Effect.provideContext(owner.context));
          expect(stuck.items).toEqual([]);
          expect(stuck).not.toHaveProperty('nextCursor');
          expect(owner.asked).toHaveLength(1);
          // the next page of the backlog is another request: it asks the owner again, and only once
          const waiting = yield* reads
            .list({ attention: ['IN_PROGRESS'], limit: 1, scope })
            .pipe(Effect.provideContext(owner.context));
          expect(waiting.items).toHaveLength(1);
          const next = yield* reads
            .list({ attention: ['IN_PROGRESS'], cursor: yield* cursorOf(waiting), limit: 1, scope })
            .pipe(Effect.provideContext(owner.context));
          expect(next.items).toHaveLength(1);
          expect(owner.asked).toHaveLength(3);
          // a verdict is never carried into a request the owner refuses
          const hidden = visibilityDouble(() => 'NOT_VISIBLE');
          expect(
            yield* failureOf(
              reads
                .list({ attention: ['NEEDS_REEVALUATION'], limit: 1, scope })
                .pipe(Effect.provideContext(hidden.context)),
            ),
          ).toBe('ReadHandlerNotFound');
          expect(hidden.asked).toHaveLength(1);
        }),
    );

    suite.effect(
      '[AC-03 ACC-02] a DETAIL cannot be used to probe existence: an owner that cannot answer looks exactly like absent or foreign',
      () =>
        Effect.gen(function* detailOracle() {
          const { client, world } = yield* setup();
          const own = yield* submitOne(world, {
            counterpartyId: 'counterparty-1',
            legalEntityId: LEGAL_ENTITY_ONE,
            occurrenceId: 'own-scoped',
          });
          const foreign = yield* submitOne(world, {
            counterpartyId: 'counterparty-1',
            legalEntityId: LEGAL_ENTITY_TWO,
            occurrenceId: 'foreign-scoped',
          });
          const tenantLevel = yield* submitOne(world, { legalEntityId: LEGAL_ENTITY_ONE, occurrenceId: 'plain' });
          const reads = yield* readsOf(client, world, { legalEntityId: LEGAL_ENTITY_ONE });
          const answers = [
            ['an owner outage', visibilityDouble(() => 'UNAVAILABLE')],
            ['no owner composed', visibilityDouble(() => 'NOT_COMPOSED')],
            ['not visible', visibilityDouble(() => 'NOT_VISIBLE')],
          ] as const;
          for (const [label, owner] of answers) {
            const outcomes = yield* Effect.forEach(
              [own, foreign, NOT_AN_INTENT],
              (intentId) => failureOf(reads.detail({ intentId }).pipe(Effect.provideContext(owner.context))),
              { concurrency: 1 },
            );
            // an intent of the caller's own Legal Entity, a foreign one and a missing one are ONE answer, whatever the owner says
            expect({ label, outcomes }).toEqual({
              label,
              outcomes: ['ReadHandlerNotFound', 'ReadHandlerNotFound', 'ReadHandlerNotFound'],
            });
          }
          // a message of the caller's own scope that needs no owner is still readable while the owners are down
          const [[, outage]] = answers;
          expect(
            (yield* reads.detail({ intentId: tenantLevel }).pipe(Effect.provideContext(outage.context))).message
              .intentId,
          ).toBe(tenantLevel);
          // and the visible own message is readable once its owner says so
          const visible = visibleToAll();
          expect(
            (yield* reads.detail({ intentId: own }).pipe(Effect.provideContext(visible.context))).message.intentId,
          ).toBe(own);
        }),
    );

    suite.effect(
      '[S06b AC-03] identical e-mail in two Parties and a shared mailbox are never merged: each scope and each recipient stands alone',
      () =>
        Effect.gen(function* sharedMailbox() {
          const { client, world } = yield* setup();
          // two Parties (profiles) whose recipients resolve to the SAME endpoint mask
          const partyA = yield* submitOne(world, { occurrenceId: 'same-mail', profileId: 'party-a' });
          const partyB = yield* submitOne(world, { occurrenceId: 'same-mail', profileId: 'party-b' });
          // two recipients that share one mailbox, in the same scope: two messages, two recipient references, never one merged
          const sharedOne = yield* submitOne(world, { occurrenceId: 'shared-1', recipient: 'customer-1' });
          const sharedTwo = yield* submitOne(world, { occurrenceId: 'shared-2', recipient: 'customer-2' });
          const reads = yield* readsOf(client, world);
          const onlyPartyB = visibilityDouble((query) =>
            query.scope.profileRef?.resourceId === 'party-b' ? 'VISIBLE' : 'NOT_VISIBLE',
          );
          const asB = yield* reads
            .list({ scope: { profileRef: profileRef('party-b') } })
            .pipe(Effect.provideContext(onlyPartyB.context));
          expect(idsOf(asB)).toEqual([partyB]);
          // the same mask in another Party grants no history of the first: its owner says not visible, so it is not found
          expect(
            yield* failureOf(
              reads
                .list({ scope: { profileRef: profileRef('party-a') } })
                .pipe(Effect.provideContext(onlyPartyB.context)),
            ),
          ).toBe('ReadHandlerNotFound');
          expect(
            yield* failureOf(reads.detail({ intentId: partyA }).pipe(Effect.provideContext(onlyPartyB.context))),
          ).toBe('ReadHandlerNotFound');
          const tenantPage = yield* reads.list().pipe(Effect.provideContext(visibleToAll().context));
          const recipientOf = (id: string) => tenantPage.items.find(({ intentId }) => intentId === id)?.recipient;
          expect([recipientOf(sharedOne)?.ref.resourceId, recipientOf(sharedTwo)?.ref.resourceId]).toEqual([
            'customer-1',
            'customer-2',
          ]);
          expect(recipientOf(sharedOne)?.endpointMask).toBe(recipientOf(sharedTwo)?.endpointMask);
          // the identity of each message is its own: the mask never stands for a recipient, a Party or a profile
          expect(sharedOne).not.toBe(sharedTwo);
        }),
    );

    suite.effect(
      '[ACC-01 field permission] a role without the mask permission reads the history without the masked recipient endpoint',
      () =>
        Effect.gen(function* maskPermission() {
          const { client, world } = yield* setup();
          const { intentId } = yield* decideOne(world);
          const visibility = visibleToAll();
          const reads = yield* readsOf(client, world, { access: { [LIST]: 'allowed', [READ]: 'allowed' } });
          const page = yield* reads.list().pipe(Effect.provideContext(visibility.context));
          const detail = yield* reads.detail({ intentId }).pipe(Effect.provideContext(visibility.context));
          expect(page.items[0]?.recipient).not.toHaveProperty('endpointMask');
          expect(detail.message.recipient).not.toHaveProperty('endpointMask');
          expect(page.items[0]?.recipient.ref.resourceId).toBe('customer-1');
          expect(JSON.stringify([page, detail])).not.toContain('example.test');
        }),
    );
  },
);

/** A row filter that names a record scope: the gate can never produce one for these scope-wide Reads. */
const recordScopedFilter = (intentId: string): ListAccessPredicate => ({
  groups: [{ clauses: [{ conditions: [{ _tag: 'RecordKeyIn', recordKeys: [RecordKeySchema.make(intentId)] }] }] }],
});
const SCOPE_WIDE_FILTER: ListAccessPredicate = { groups: [] };

const rowFilterScenario = Effect.gen(function* rowFilter() {
  const { world } = yield* setup();
  const ids = yield* Effect.forEach(['f1', 'f2', 'f3'], (occurrenceId) => submitOne(world, { occurrenceId }), {
    concurrency: 1,
  });
  const scope = yield* operationalScopeOf({ access: allowed, tenantId: world.tenantId });
  const visibility = visibleToAll();
  const outcome = yield* world.database
    .inTenant(world.tenantId, (tx) =>
      Effect.gen(function* inTransaction() {
        const service = yield* messageHistoryReadService(tx, scope);
        const options = { includeEndpointMask: true };
        const unfiltered = yield* service.list({ limit: 2 }, options);
        const scopeWide = yield* service.list({ limit: 2 }, { ...options, listAccess: SCOPE_WIDE_FILTER });
        // a record-scoped filter on the newest, the oldest and an unrelated record: whatever it names, no short page with a
        // cursor (the hidden rows would leak through `more`), no page at all
        const filtered = yield* Effect.forEach(
          [ids[0] ?? '', ids[1] ?? '', ids[2] ?? '', NOT_AN_INTENT],
          (intentId) =>
            Effect.all(
              {
                detail: failureOf(
                  service.detail(
                    { intentId: ids[0] ?? NOT_AN_INTENT },
                    { ...options, listAccess: recordScopedFilter(intentId) },
                  ),
                ),
                list: failureOf(service.list({ limit: 2 }, { ...options, listAccess: recordScopedFilter(intentId) })),
              },
              { concurrency: 1 },
            ),
          { concurrency: 1 },
        );
        return { filtered, scopeWide, unfiltered };
      }),
    )
    .pipe(Effect.provideContext(visibility.context));
  expect(outcome.unfiltered.items).toHaveLength(2);
  expect(outcome.unfiltered.nextCursor).toBeDefined();
  expect(outcome.scopeWide).toEqual(outcome.unfiltered);
  expect(outcome.filtered).toEqual(
    Array.from({ length: 4 }, () => ({
      detail: 'ReadHandlerExecutionError',
      list: 'ReadHandlerExecutionError',
    })),
  );
});

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'The row filter of the list is never applied after the page was read (#1409, AUTHORIZATION: no fetch-then-filter)',
  (suite) => {
    it('declares both Reads scope-wide, so no record selector is offered and only the all-in-scope filter can exist', () => {
      for (const read of [messageHistoryListRead, messageHistoryDetailRead]) {
        expect(read.descriptor.accessDeclaration?.selectors).toEqual([]);
        expect(read.descriptor.accessTarget).toBeUndefined();
      }
      expect(messageHistoryListRead.descriptor.accessKind).toBe('list');
    });

    suite.effect(
      '[listAccess] the all-in-scope filter pages exactly as no filter does, and a record-scoped filter yields NO page and NO cursor',
      () => rowFilterScenario,
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'A page of the history is loaded with a bounded number of statements (#1409)',
  (suite) => {
    suite.effect('[N+1] the owner statements of a list do not grow with the number of messages on the page', () =>
      Effect.gen(function* boundedStatements() {
        const { client, world } = yield* setup();
        yield* Effect.forEach(['n1', 'n2', 'n3', 'n4', 'n5'], (occurrenceId) => submitOne(world, { occurrenceId }), {
          concurrency: 1,
        });
        const visibility = visibleToAll();
        const one = yield* readsOf(client, world);
        expect((yield* one.list({ limit: 1 }).pipe(Effect.provideContext(visibility.context))).items).toHaveLength(1);
        const many = yield* readsOf(client, world);
        expect((yield* many.list().pipe(Effect.provideContext(visibility.context))).items).toHaveLength(5);
        // the page query, the three statements of requests, decisions and intents and one per append-only child table (eight,
        // with the recovery evaluations and the conflict resolutions of #1403, two more for the provider observations and the
        // no-message decisions of #1402, the attempt bindings of #1672, and Core's one page query of the delivery state of the
        // page's messages, #1660): the same for one message and for five, which is the N+1 guard
        expect(many.ownerStatements()).toBe(one.ownerStatements());
        expect(many.ownerStatements()).toBeLessThanOrEqual(16);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'History reads, refusals and permission changes never delete or rewrite (#1409, ACC-12, AC-08)',
  (suite) => {
    suite.effect(
      '[S15 AC-08] a read after the retention window, a refusal and a page leave every row as it was, and the database itself refuses the destructive verbs',
      () =>
        Effect.gen(function* nothingDestroyed() {
          const { client, world } = yield* setup();
          const { intentId } = yield* decideOne(world);
          const before = JSON.stringify(yield* historyRows(world));
          const visibility = visibleToAll();
          // every Read runs a century after the rows were written: the read time branches nothing
          const reads = yield* readsOf(client, world);
          yield* reads.list({ limit: 1 }).pipe(Effect.provideContext(visibility.context));
          yield* reads.detail({ intentId }).pipe(Effect.provideContext(visibility.context));
          const denied = yield* readsOf(client, world, { access: 'denied' });
          yield* denied.list().pipe(Effect.provideContext(visibility.context), Effect.ignore);
          yield* denied.detail({ intentId }).pipe(Effect.provideContext(visibility.context), Effect.ignore);
          expect(JSON.stringify(yield* historyRows(world))).toBe(before);
          // the database itself refuses the destructive verbs to the runtime role the Reads run as: every one of them fails with
          // the privilege error (42501), not with an arbitrary failure of the statement
          const destructive = [
            world.read((tx) => tx.delete(messageIntents)),
            world.read((tx) => tx.delete(communicationRequests)),
            world.read((tx) => tx.delete(communicationDecisions)),
            world.read((tx) => tx.delete(deliveryAttempts)),
            world.read((tx) => tx.delete(providerObservations)),
            world.read((tx) => tx.update(messageIntents).set({ status: 'NOT_SENT' })),
            world.read((tx) => tx.update(communicationRequests).set({ purpose: 'x' })),
          ];
          const causes = yield* Effect.forEach(
            destructive,
            (attempt) =>
              attempt.pipe(
                Effect.flip,
                Effect.map((failure) => sqlStateOf(failure)),
              ),
            { concurrency: 1 },
          );
          expect(causes).toEqual(destructive.map(() => '42501'));
          expect(JSON.stringify(yield* historyRows(world))).toBe(before);
        }),
    );

    suite.effect(
      '[AC-08 ACC-12] provider success adds a fact and rewrites none: every earlier row is byte for byte unchanged',
      () =>
        Effect.gen(function* providerSuccess() {
          const { client, world } = yield* setup();
          const { intentId } = yield* decideOne(world);
          yield* step(world, handoffDouble(), intentId);
          const [attempt] = yield* world.read((tx) => tx.select().from(deliveryAttempts));
          const before = yield* historyRows(world);
          yield* ingest(
            world,
            step22Double.delivered(targetOf(world, intentId, attempt?.attemptId ?? ''), {
              key: 'evt-delivered-2',
              observedAt: yield* minutesFromNow(2),
            }),
          );
          const after = yield* historyRows(world);
          expect(after.observations).toHaveLength(before.observations.length + 1);
          for (const table of ['attempts', 'decisions', 'intents', 'requests', 'stops'] as const) {
            expect(JSON.stringify(after[table])).toBe(JSON.stringify(before[table]));
          }
          const priorIds = new Set(before.observations.map((row) => row.observationId));
          const retained = after.observations.filter((row) => priorIds.has(row.observationId));
          expect(JSON.stringify(retained)).toBe(JSON.stringify(before.observations));
          const reads = yield* readsOf(client, world);
          const page = yield* reads.list().pipe(Effect.provideContext(visibleToAll().context));
          expect(page.items[0]?.headline.status).toBe('DELIVERED');
        }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'Operational diagnostics are the same safe history (#1672, #1660)',
  (suite) => {
    suite.effect(
      'shows the provider correlation of an unresolved attempt only with its field permission, and reading changes nothing',
      () =>
        Effect.gen(function* diagnostics() {
          const { client, world } = yield* setup();
          const { intentId } = yield* decideOne(world);
          const handoff = handoffDouble(providerAnswers.timeout);
          yield* stepWith(world, handoff, intentId);
          const before = JSON.stringify(yield* historyRows(world));
          const visibility = visibleToAll();

          const without = yield* readsOf(client, world);
          const plain = yield* without.detail({ intentId }).pipe(Effect.provideContext(visibility.context));
          expect(plain.message).not.toHaveProperty('providerCorrelation');
          expect(JSON.stringify(plain)).not.toMatch(/fixture-provider|fixture-account/u);
          // what is unresolved and who has to find out is part of the headline, with or without the correlation
          expect(plain.message.headline).toMatchObject({
            reasonCodes: ['EFFECT_UNKNOWN_RECONCILIATION_REQUIRED'],
            responsibleCapability: 'MESSAGING_ADAPTER',
            status: 'INDETERMINATE',
          });

          const granted = yield* readsOf(client, world, { access: { ...allowed, [READ_CORRELATION]: 'allowed' } });
          const detail = yield* granted.detail({ intentId }).pipe(Effect.provideContext(visibility.context));
          expect(detail.message.providerCorrelation).toEqual([
            {
              accountRef: 'fixture-account',
              attemptNumber: 1,
              environment: 'fixture',
              providerKey: 'fixture-provider',
              responsibleCapability: 'MESSAGING_ADAPTER',
              unresolvedReason: 'EFFECT_UNKNOWN_RECONCILIATION_REQUIRED',
            },
          ]);
          // no digest, idempotency key, configuration or content travels with it
          expect(JSON.stringify(detail)).not.toMatch(
            /ontos-(?:[a-z0-9]+-)?attempt-|fixture-content-digest|fixture-digest-key/u,
          );
          const page = yield* granted.list().pipe(Effect.provideContext(visibility.context));
          expect(page.items).toHaveLength(1);
          expect(page.items[0]).not.toHaveProperty('providerCorrelation');
          expect(page.items[0]?.headline.responsibleCapability).toBe('MESSAGING_ADAPTER');

          // the correlation permission alone reads nothing, and no Read sends or writes
          const alone = yield* readsOf(client, world, { access: { [READ_CORRELATION]: 'allowed' } });
          expect(yield* failureOf(alone.detail({ intentId }).pipe(Effect.provideContext(visibility.context)))).toBe(
            'ReadPermissionDenied',
          );
          expect(handoff.calls).toHaveLength(1);
          expect(JSON.stringify(yield* historyRows(world))).toBe(before);
        }),
    );

    suite.effect('keeps a Privacy stop, a provider suppression and an unknown effect apart in the list', () =>
      Effect.gen(function* distinctReasons() {
        const { client, world } = yield* setup();
        const unknown = yield* submitOne(world, { occurrenceId: 'unknown' });
        yield* stepWith(world, handoffDouble(providerAnswers.timeout), unknown);
        const dropped = yield* submitOne(world, { occurrenceId: 'dropped' });
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), dropped);
        const [attempt] = yield* world.read((tx) =>
          tx.select().from(deliveryAttempts).where(eq(deliveryAttempts.intentId, dropped)),
        );
        yield* ingest(
          world,
          step22Double.bounced(
            targetOf(world, dropped, attempt?.attemptId ?? ''),
            { key: 'evt-dropped', observedAt: yield* minutesFromNow(1) },
            'DROPPED_BY_PROVIDER',
          ),
        );
        const stopped = yield* submitOne(world, { occurrenceId: 'privacy', recipient: 'customer-2' });
        world.privacy.answers.set('customer-2', privacyNotAllowed());
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), stopped);

        const reads = yield* readsOf(client, world);
        const page = yield* reads.list().pipe(Effect.provideContext(visibleToAll().context));
        const byId = new Map(page.items.map((item) => [item.intentId, item.headline]));
        expect(byId.get(unknown)).toMatchObject({
          reasonCodes: ['EFFECT_UNKNOWN_RECONCILIATION_REQUIRED'],
          status: 'INDETERMINATE',
        });
        expect(byId.get(stopped)).toMatchObject({ reasonCodes: ['PRIVACY_NOT_ALLOWED'], status: 'SUPPRESSED' });
        expect(byId.get(dropped)).toMatchObject({
          permittedNextStep: 'SOURCE_OWNER_DECIDES',
          providerAccepted: true,
          reasonCodes: ['DROPPED_BY_PROVIDER'],
          responsibleCapability: 'MESSAGING_ADAPTER',
          status: 'FAILED',
        });
        expect(byId.get(stopped)).toMatchObject({
          permittedNextStep: 'SOURCE_OWNER_DECIDES',
          responsibleCapability: 'PRIVACY',
        });
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'The history list is the backlog of its exact scope (#1672, #1660)',
  (suite) => {
    suite.effect(
      'lists only the waiting and unresolved messages, with their reason, owner, age and next step, and writes nothing',
      () =>
        Effect.gen(function* backlog() {
          const { client, world } = yield* setup();
          // oldest first, so the finished messages are the NEWEST rows a filtered page has to step over
          const waiting = yield* submitOne(world, { occurrenceId: 'waiting' });
          const unknown = yield* submitOne(world, { occurrenceId: 'unknown' });
          yield* stepWith(world, handoffDouble(providerAnswers.timeout), unknown);
          const stopped = yield* submitOne(world, { occurrenceId: 'privacy', recipient: 'customer-2' });
          world.privacy.answers.set('customer-2', privacyNotAllowed());
          yield* stepWith(world, handoffDouble(providerAnswers.accepted), stopped);
          const accepted = yield* submitOne(world, { occurrenceId: 'accepted' });
          const handoff = handoffDouble(providerAnswers.accepted);
          yield* stepWith(world, handoff, accepted);
          const before = JSON.stringify(yield* historyRows(world));
          const reads = yield* readsOf(client, world);
          const visibility = visibleToAll();

          const open = yield* reads
            .list({ attention: ['IN_PROGRESS', 'NEEDS_RECONCILIATION', 'NEEDS_REEVALUATION', 'UNKNOWN'] })
            .pipe(Effect.provideContext(visibility.context));
          expect(open.nextCursor).toBeUndefined();
          expect(open.items.map(({ headline, intentId }) => [intentId, headline])).toMatchObject([
            [
              unknown,
              {
                attention: 'UNKNOWN',
                permittedNextStep: 'RECORD_QUALIFIED_EVIDENCE',
                responsibleCapability: 'MESSAGING_ADAPTER',
              },
            ],
            [
              waiting,
              {
                attention: 'IN_PROGRESS',
                permittedNextStep: 'INSPECT_CORE_DELIVERY',
                reasonCodes: ['HANDOFF_NOT_EVALUATED'],
                responsibleCapability: 'CORE_DELIVERY',
              },
            ],
          ]);
          expect(
            open.items.every(({ decidedAt, lastEventAt }) => decidedAt !== undefined && lastEventAt !== undefined),
          ).toBe(true);

          const failed = yield* reads.list({ attention: ['FAILURE'] }).pipe(Effect.provideContext(visibility.context));
          expect(failed.items).toMatchObject([
            {
              headline: {
                permittedNextStep: 'SOURCE_OWNER_DECIDES',
                reasonCodes: ['PRIVACY_NOT_ALLOWED'],
                responsibleCapability: 'PRIVACY',
              },
              intentId: stopped,
            },
          ]);

          // a page is bounded by the rows it scanned: following the cursor reaches every waiting row exactly once
          const seen: string[] = [];
          let page = yield* reads
            .list({ attention: ['IN_PROGRESS', 'UNKNOWN'], limit: 1 })
            .pipe(Effect.provideContext(visibility.context));
          seen.push(...idsOf(page));
          while (page.nextCursor !== undefined) {
            page = yield* reads
              .list({ attention: ['IN_PROGRESS', 'UNKNOWN'], cursor: yield* cursorOf(page), limit: 1 })
              .pipe(Effect.provideContext(visibility.context));
            seen.push(...idsOf(page));
          }
          expect(seen).toEqual([unknown, waiting]);

          expect(JSON.stringify([open, failed])).not.toMatch(ADDRESS_LIKE);
          expect(handoff.calls).toHaveLength(1);
          expect(JSON.stringify(yield* historyRows(world))).toBe(before);
        }),
    );

    suite.effect('shows another Tenant nothing of the backlog and refuses it without the list permission', () =>
      Effect.gen(function* foreignBacklog() {
        const { client, world } = yield* setup();
        const waiting = yield* submitOne(world, { occurrenceId: 'waiting' });
        const unknown = yield* submitOne(world, { occurrenceId: 'unknown' });
        yield* stepWith(world, handoffDouble(providerAnswers.timeout), unknown);
        const other = yield* intakeWorld(yield* makeRuntimeDatabase(), { recipients: RECIPIENTS });
        const visibility = visibleToAll();
        const foreign = yield* readsOf(client, other);

        const page = yield* foreign
          .list({ attention: ['IN_PROGRESS', 'UNKNOWN'] })
          .pipe(Effect.provideContext(visibility.context));
        expect(page.items).toEqual([]);
        expect(page.nextCursor).toBeUndefined();
        expect(JSON.stringify(page)).not.toContain(waiting);
        expect(
          yield* failureOf(foreign.detail({ intentId: unknown }).pipe(Effect.provideContext(visibility.context))),
        ).toBe('ReadHandlerNotFound');
        const unpermitted = yield* readsOf(client, world, { access: {} });
        expect(
          yield* failureOf(
            unpermitted.list({ attention: ['UNKNOWN'] }).pipe(Effect.provideContext(visibility.context)),
          ),
        ).toBe('ReadPermissionDenied');
      }),
    );
  },
);

type Attention = NonNullable<MessageHistoryListRequest['attention']>;

/** A provider double that answers by the number of the call: the first call gets the first answer, the rest the last. */
const scripted = (...answers: readonly (typeof providerAnswers)[keyof typeof providerAnswers][]) => {
  let index = 0;
  return handoffDouble(() => {
    const answer = answers[Math.min(index, answers.length - 1)] ?? providerAnswers.accepted;
    index += 1;
    return answer();
  });
};
const unconfigured = () => Effect.succeed({ kind: 'UNAVAILABLE', reason: 'configuration' } as const);
const ALL_ATTENTIONS = [
  'FAILURE',
  'IN_PROGRESS',
  'NEEDS_RECONCILIATION',
  'NEEDS_REEVALUATION',
  'NO_FAILURE',
  'UNKNOWN',
] as const;

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'The SQL candidates of the backlog filter lose no message the derivation would list (#1672)',
  (suite) => {
    suite.effect('lists, for every attention value, exactly the messages the unfiltered list derives it for', () =>
      Effect.gen(function* agreement() {
        const client = yield* nativeRuntimeClient;
        const world = yield* intakeWorld(yield* makeRuntimeDatabase(), {
          recipients: RECIPIENTS,
          types: [recoverableType()],
        });
        const make = (name: string, recipient = 'customer-1') => submitOne(world, { occurrenceId: name, recipient });
        const targetOfFirst = (intentId: Parameters<typeof targetOf>[1]) =>
          attemptsOf(world, intentId).pipe(
            Effect.flatMap(([first]) =>
              first === undefined
                ? Effect.die(`the message ${intentId} has no attempt to observe`)
                : Effect.succeed(targetOf(world, intentId, first.attemptId)),
            ),
          );
        const now = yield* minutesFromNow(0);
        const later = yield* minutesFromNow(5);
        const at = (key: string, observedAt = now) => ({ key, observedAt });

        yield* make('waiting');
        const clean = yield* make('clean');
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), clean);
        const delivered = yield* make('delivered');
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), delivered);
        yield* ingest(world, step22Double.delivered(yield* targetOfFirst(delivered), at('d-1')));
        const unknown = yield* make('unknown');
        yield* stepWith(world, handoffDouble(providerAnswers.timeout), unknown);
        const rejected = yield* make('rejected');
        yield* stepWith(world, handoffDouble(providerAnswers.refused), rejected);
        // two attempts, the first refused and the second accepted
        const retried = yield* make('retried');
        const retrying = scripted(providerAnswers.rateLimited, providerAnswers.accepted);
        yield* stepWith(world, retrying, retried);
        yield* stepWith(world, retrying, retried);
        expect((yield* attemptsOf(world, retried)).map(({ state }) => state)).toEqual(['REJECTED', 'ACCEPTED']);
        const soft = yield* make('soft');
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), soft);
        yield* ingest(world, step22Double.bounced(yield* targetOfFirst(soft), at('b-soft'), 'BOUNCED_TRANSIENT'));
        // an acceptance proven by reconciliation after a dispute, which a later reconciliation settled
        const settled = yield* make('settled');
        yield* stepWith(world, handoffDouble(providerAnswers.timeout), settled);
        const settledTarget = yield* targetOfFirst(settled);
        expect(yield* ingest(world, step22Double.acceptanceProven(settledTarget, at('r-1')))).toBe('RECORDED');
        expect(yield* ingest(world, step22Double.acceptanceProven(settledTarget, at('r-1', later)))).toBe('CONFLICT');
        yield* reconcileOnly(world, settled, [step22Double.acceptanceProven(settledTarget, at('r-2', later))]);
        expect(yield* resolutionsOf(world, settled)).toHaveLength(1);
        // a delivery that is disputed and not settled
        const disputed = yield* make('disputed');
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), disputed);
        const disputedTarget = yield* targetOfFirst(disputed);
        yield* ingest(world, step22Double.delivered(disputedTarget, at('d-2')));
        expect(yield* ingest(world, step22Double.delivered(disputedTarget, at('d-2', later)))).toBe('CONFLICT');
        const reconciledAway = yield* make('reconciled-away');
        yield* stepWith(world, handoffDouble(providerAnswers.timeout), reconciledAway);
        yield* ingest(world, step22Double.nonAcceptanceProven(yield* targetOfFirst(reconciledAway), at('n-1')));
        const contradicted = yield* make('contradicted');
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), contradicted);
        yield* ingest(world, step22Double.nonAcceptanceProven(yield* targetOfFirst(contradicted), at('n-2')));
        // a delivery proven on an attempt whose own answer was unknown, and on one that was refused
        const lateDelivered = yield* make('late-delivered');
        yield* stepWith(world, handoffDouble(providerAnswers.timeout), lateDelivered);
        yield* ingest(world, step22Double.delivered(yield* targetOfFirst(lateDelivered), at('d-3')));
        const refusedThenDelivered = yield* make('refused-delivered');
        yield* stepWith(world, handoffDouble(providerAnswers.refused), refusedThenDelivered);
        yield* ingest(world, step22Double.delivered(yield* targetOfFirst(refusedThenDelivered), at('d-4')));
        const broken = yield* make('configuration');
        yield* stepWith(world, handoffDouble(unconfigured), broken);
        // a permanent bounce blocks the address, so the message after it is stopped before any send (a suppression known beforehand)
        const hard = yield* make('hard');
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), hard);
        yield* ingest(world, step22Double.bounced(yield* targetOfFirst(hard), at('b-hard'), 'BOUNCED_PERMANENT'));
        const blocked = yield* make('blocked');
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), blocked);
        expect(yield* attemptsOf(world, blocked)).toEqual([]);
        // Privacy: a proven stop, a held one, a stop that an accepted attempt superseded, a recovery held after a refusal
        const privacyStopped = yield* make('privacy-proven', 'customer-2');
        world.privacy.answers.set('customer-2', privacyNotAllowed());
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), privacyStopped);
        const held = yield* make('privacy-held', 'customer-2');
        world.privacy.answers.set('customer-2', privacyIndeterminate);
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), held);
        const superseded = yield* make('stop-then-accepted', 'customer-2');
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), superseded);
        world.privacy.answers.set('customer-2', privacyAllowed);
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), superseded);
        const recoveryHeld = yield* make('recovery-held', 'customer-2');
        yield* stepWith(world, handoffDouble(providerAnswers.rateLimited), recoveryHeld);
        world.privacy.answers.set('customer-2', privacyIndeterminate);
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), recoveryHeld);

        world.privacy.answers.set('customer-2', privacyAllowed);
        const dropped = yield* make('dropped', 'customer-2');
        yield* stepWith(world, handoffDouble(providerAnswers.accepted), dropped);
        yield* ingest(world, step22Double.bounced(yield* targetOfFirst(dropped), at('b-drop'), 'DROPPED_BY_PROVIDER'));

        const reads = yield* readsOf(client, world);
        const visibility = visibleToAll();
        const everything = yield* reads.list().pipe(Effect.provideContext(visibility.context));
        expect(everything.items).toHaveLength(21);
        const idsFiltered = Effect.fn('HistoryAccessTest.idsFiltered')(function* filteredIds(attention: Attention) {
          const seen: string[] = [];
          let page = yield* reads.list({ attention, limit: 3 }).pipe(Effect.provideContext(visibility.context));
          seen.push(...idsOf(page));
          while (page.nextCursor !== undefined) {
            page = yield* reads
              .list({ attention, cursor: yield* cursorOf(page), limit: 3 })
              .pipe(Effect.provideContext(visibility.context));
            seen.push(...idsOf(page));
          }
          return seen.toSorted();
        });
        for (const value of ALL_ATTENTIONS) {
          const expected = everything.items
            .filter(({ headline }) => headline.attention === value)
            .map(({ intentId }) => intentId);
          // the shapes above reach every value, so no comparison is vacuous
          expect(expected.length).toBeGreaterThan(0);
          expect(yield* idsFiltered([value])).toEqual(expected.toSorted());
        }
        const rare: Attention = ['IN_PROGRESS', 'NEEDS_RECONCILIATION', 'NEEDS_REEVALUATION', 'UNKNOWN'];
        expect(yield* idsFiltered(rare)).toEqual(
          everything.items
            .filter(({ headline }) => rare.includes(headline.attention))
            .map(({ intentId }) => intentId)
            .toSorted(),
        );
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'A filtered page is bounded by what it scans, and says so when the budget ends (#1672)',
  (suite) => {
    suite.effect('reaches a rare attention value past many old failed messages on its first page', () =>
      Effect.gen(function* rare() {
        const { client, world } = yield* setup();
        const unknown = yield* submitOne(world, { occurrenceId: 'rare-unknown' });
        yield* stepWith(world, handoffDouble(providerAnswers.timeout), unknown);
        world.privacy.answers.set('customer-2', privacyNotAllowed());
        for (let index = 0; index < 12; index += 1) {
          const failed = yield* submitOne(world, {
            occurrenceId: `old-failed-${String(index)}`,
            recipient: 'customer-2',
          });
          yield* stepWith(world, handoffDouble(providerAnswers.accepted), failed);
        }
        const reads = yield* readsOf(client, world);
        const page = yield* reads
          .list({ attention: ['UNKNOWN'], limit: 2 })
          .pipe(Effect.provideContext(visibleToAll().context));
        expect(idsOf(page)).toEqual([unknown]);
        expect(page.nextCursor).toBeUndefined();
        expect(page).not.toHaveProperty('scanBudgetSpent');
      }),
    );

    suite.effect(
      'fills a page across several scanned pages and reports a spent budget instead of a silent empty page',
      () =>
        Effect.gen(function* budget() {
          const { client, world } = yield* setup();
          const unknown = yield* submitOne(world, { occurrenceId: 'oldest-unknown' });
          yield* stepWith(world, handoffDouble(providerAnswers.timeout), unknown);
          // newer messages that the SQL candidates keep (an attempt without a request) although they are only in progress
          for (let index = 0; index < MESSAGE_HISTORY_MAX_SCAN_PAGES + 2; index += 1) {
            const intentId = yield* submitOne(world, { occurrenceId: `broken-${String(index)}` });
            yield* stepWith(world, handoffDouble(unconfigured), intentId);
          }
          const reads = yield* readsOf(client, world);
          const visibility = visibleToAll();
          const first = yield* reads
            .list({ attention: ['UNKNOWN'], limit: 1 })
            .pipe(Effect.provideContext(visibility.context));
          expect(first.items).toEqual([]);
          expect(first.nextCursor).toBeDefined();
          expect(first.scanBudgetSpent).toBe(true);
          const second = yield* reads
            .list({ attention: ['UNKNOWN'], cursor: yield* cursorOf(first), limit: 1 })
            .pipe(Effect.provideContext(visibility.context));
          expect(idsOf(second)).toEqual([unknown]);
          expect(second.nextCursor).toBeUndefined();
          expect(second).not.toHaveProperty('scanBudgetSpent');
        }),
    );
  },
);
