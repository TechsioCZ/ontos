import { eq, getTableName } from 'drizzle-orm';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { deliveryAttemptBindings, messageIntents, COMMUNICATIONS_TABLES } from '../../src/database/schema.ts';
import { ProcessingScopeDeclaration } from '../../src/domain/intake/scope-declaration.ts';
import { currentResendProviderKeyOf } from '../../src/integrations/resend/resend-submission.service.ts';
import { privacyOwnerCoverageForScope } from '../../src/services/privacy-owner-coverage.service.ts';
import type { PrivacyOwnerCoverageOptions } from '../../src/services/privacy-owner-coverage.service.ts';
import { assetRef, LINK_CANARY } from '../support/document-owner-double.ts';
import { documentWorld } from '../support/document-world.spec.ts';
import { intakeRunnerOver } from '../support/intake-runner.ts';
import { baseIdentity, seedLanguages } from '../support/language-fixtures.ts';
import { stepOver, decideOne, ingest, intentIdAt, minutesFromNow, step, targetOf } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { communicationRequest, handoffDouble, originalRecipient } from '../support/intake-fixtures.ts';
import { decided, intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativePlatform } from '../support/persistence.fixture.ts';
import { coverageOf, operationalScope, subject } from '../support/privacy-coverage-world.ts';
import { attemptsOf } from '../support/recovery-world.ts';
import { providerAnswering, resendAdapter, senderOf, variablesOf } from '../support/resend-adapter-world.ts';
import type { ProviderSide } from '../support/resend-adapter-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import {
  FIXTURE_APPROVER_ROLE,
  FIXTURE_CONTACT_OWNER,
  FIXTURE_CONTACT_RESOURCE_TYPE,
  nRecipientPolicyType,
} from '../unit/support/catalog-fixtures.ts';
import { processingScope } from '../unit/support/privacy-fixtures.ts';
import { binding, ORIGINAL_ADDRESS } from '../unit/support/recipient-fixtures.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1670, #1671] The external copies of one subject, read by the owner coverage from the stored attempts, their bindings and
 * observations on native PostgreSQL. The submissions go through the real step and, where a binding matters, the REAL
 * Messaging Adapter over a TEST DOUBLE of the provider's HTTP side. Every sender, credential, processing relationship and
 * backup evaluation is FICTIONAL; nothing here is evidence of Resend or of what a provider keeps.
 */

const ACCOUNT_X = 'resend:account-x:production';
const ACCOUNT_Y = 'resend:account-y:production';
const COPY_SCOPE = 'communications.provider-copy-working-copy-protection';

const setup = () => makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database)));

const lostConnection: ProviderSide = (request) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({ cause: 'connection reset', request }),
    }),
  );

const evaluated: PrivacyOwnerCoverageOptions = {
  backup: {
    evidenceRef: 'FICTIONAL-backup-evaluation-1',
    kind: 'EVALUATED',
    observedAt: DateTime.makeUnsafe('2026-11-19T10:00:00.000Z'),
  },
  eligibility: {},
  supplied: {},
};
const related = (providerKey: string, ref = 'FICTIONAL-relationship-direct'): PrivacyOwnerCoverageOptions => ({
  ...evaluated,
  externalRelationships: [{ processingRelationshipRef: ref, providerKey, validFromMillis: 0 }],
});

const answerOf = (world: World, options: PrivacyOwnerCoverageOptions) =>
  coverageOf(world, [subject('customer-1')], options).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.die('the owner answered not found'), onSome: Effect.succeed })),
  );

type Answer = Effect.Success<ReturnType<typeof answerOf>>;

const copyPart = ({ coverage }: Answer) => {
  const part = coverage.coverageParts.find(({ scopeRef }) => scopeRef === COPY_SCOPE);
  return {
    found: part?.foundContentRefs ?? [],
    reason: part?.unresolvedReason ?? null,
    status: part?.coverageStatus,
  };
};

const disclosuresOf = ({ externalCopies }: Answer) => externalCopies.flatMap(({ disclosures }) => disclosures ?? []);

const disclosureRef = (attemptId: string) => `communications.core.provider-disclosure:${attemptId}`;

const onlyAttempt = (world: World, intentId: string) =>
  attemptsOf(world, intentId).pipe(
    Effect.flatMap(([attempt]) => (attempt === undefined ? Effect.die('no attempt') : Effect.succeed(attempt))),
  );

const submitted = Effect.fn('ExternalCopiesTest.submitted')(function* submit(provider: ProviderSide) {
  const world = yield* setup();
  const adapter = resendAdapter(provider);
  const { intentId } = yield* decideOne(world);
  yield* stepOver(world, adapter.deployed(variablesOf(senderOf(world.tenantId))), intentId);
  const attempt = yield* onlyAttempt(world, intentId);
  return { adapter, attempt, intentId, world };
});

const text = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const textRows = (rows: readonly object[]) => rows.map((row) => text(row));

const rowsOf = (world: World) =>
  world.database.inTenant(world.tenantId, (transaction) =>
    Effect.all(COMMUNICATIONS_TABLES.map((table) => transaction.select().from(table).pipe(Effect.map(textRows)))),
  );

// Keep the exact comparison, but never dump provider or recipient data into CI on failure.
const snapshotChanges = (before: readonly string[][], after: readonly string[][]) =>
  COMMUNICATIONS_TABLES.flatMap((table, index) => {
    const previous = before[index];
    const current = after[index];
    if (previous === undefined || current === undefined) {
      return [{ change: 'missing snapshot', table: getTableName(table) }];
    }
    if (text(previous) === text(current)) {
      return [];
    }
    const change = text(previous.toSorted()) === text(current.toSorted()) ? 'order only' : 'row content';
    return [{ after: current.length, before: previous.length, change, table: getTableName(table) }];
  });

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'each submission answer has its own external fact, on the original binding (#1670 AC-D1)',
  (suite) => {
    suite.effect('an accepted submission: the known scope and correlation, and no claim of a legal holder', () =>
      Effect.gen(function* accepted() {
        const { attempt, intentId, world } = yield* submitted(providerAnswering(200, { id: 'provider-message-1' }));
        const answer = yield* answerOf(world, evaluated);
        const [intent] = yield* world.read((tx) =>
          tx.select().from(messageIntents).where(eq(messageIntents.intentId, intentId)),
        );

        expect(answer.externalCopies).toMatchObject([
          {
            accountRef: 'account-x',
            environment: 'production',
            holderRef: `step-22-provider:${ACCOUNT_X}`,
            unresolvedHolder: true,
          },
        ]);
        expect(answer.externalCopies[0]).not.toHaveProperty('processingRelationshipRef');
        expect(disclosuresOf(answer)).toMatchObject([
          {
            attemptRef: `communications.core.attempt:${attempt.attemptId}`,
            certainty: 'ACCEPTED',
            configurationRef: 'sender-x-1',
            dataKinds: ['RECIPIENT_ENDPOINT', 'MESSAGE_CONTENT', 'PROVIDER_CORRELATION'],
            intentRef: `communications.core.intent:${intentId}`,
            providerRef: 'provider-message-1',
          },
        ]);
        expect(disclosuresOf(answer)[0]?.intendedUse).toMatchObject(
          (yield* Schema.decodeUnknownEffect(Schema.Struct({ intendedUse: Schema.Struct({ ref: Schema.String }) }))(
            intent?.processingScope,
          )).intendedUse,
        );
        // the holder is not established, so the part stays open although the backup was evaluated
        expect(copyPart(answer)).toMatchObject({ reason: 'EXTERNAL_COPY_HOLDER_NOT_ESTABLISHED', status: 'PARTIAL' });
        expect(copyPart(answer).found).toContain(disclosureRef(attempt.attemptId));
        expect(
          [ORIGINAL_ADDRESS, 'FICTIONAL TEST COPY', 're_fictional'].filter((value) => text(answer).includes(value)),
        ).toStrictEqual([]);
      }),
    );

    suite.effect('a lost answer without a receipt stays a possible copy at the original account, never NO_DATA', () =>
      Effect.gen(function* lost() {
        const { attempt, world } = yield* submitted(lostConnection);
        expect(attempt.state).toBe('INDETERMINATE');
        // a supplied relationship settles who holds it, never whether the provider got it
        const answer = yield* answerOf(world, related(ACCOUNT_X));
        expect(answer.externalCopies).toMatchObject([
          { disclosures: [{ certainty: 'POSSIBLE' }], holderRef: `step-22-provider:${ACCOUNT_X}` },
        ]);
        expect(disclosuresOf(answer)[0]).not.toHaveProperty('providerRef');
        expect(copyPart(answer)).toMatchObject({ reason: 'EXTERNAL_PROVIDER_EFFECT_UNKNOWN', status: 'PARTIAL' });
        expect(copyPart(answer).found).toStrictEqual([disclosureRef(attempt.attemptId)]);
        expect(answer.coverage.contentStatus).toBe('FOUND');
      }),
    );

    suite.effect('a refusal and a reconciled non-acceptance are transmissions, never an acceptance or an absence', () =>
      Effect.gen(function* notAccepted() {
        const refused = yield* submitted(providerAnswering(422, { name: 'validation_error' }));
        const answer = yield* answerOf(refused.world, evaluated);
        expect(disclosuresOf(answer)).toMatchObject([{ certainty: 'TRANSMITTED_NOT_ACCEPTED' }]);
        expect(answer.coverage.contentStatus).not.toBe('NO_DATA');

        const reconciled = yield* submitted(lostConnection);
        const observedAt = yield* minutesFromNow(0);
        yield* ingest(
          reconciled.world,
          step22Double.nonAcceptanceProven(
            targetOf(reconciled.world, reconciled.intentId, reconciled.attempt.attemptId),
            { key: 'reconciliation-1', observedAt, providerKey: ACCOUNT_X },
          ),
        );
        const after = yield* answerOf(reconciled.world, evaluated);
        expect(after.externalCopies).toMatchObject([
          { disclosures: [{ certainty: 'TRANSMITTED_NOT_ACCEPTED' }], holderRef: `step-22-provider:${ACCOUNT_X}` },
        ]);
        expect(copyPart(after).found).toContain(disclosureRef(reconciled.attempt.attemptId));
      }),
    );

    suite.effect('proven no request: an intent and an attempt alone claim no external copy', () =>
      Effect.gen(function* noRequest() {
        const world = yield* setup();
        const adapter = resendAdapter(providerAnswering(200, { id: 'never' }));
        const first = yield* decideOne(world, 'customer-1', 'occurrence-1');
        // no provider variable at all, then a configuration without a sender for this Tenant
        yield* stepOver(world, adapter.deployed({}), first.intentId);
        const second = yield* decideOne(world, 'customer-1', 'occurrence-2');
        yield* stepOver(
          world,
          adapter.deployed(variablesOf(senderOf('00000000-0000-4000-8000-0000000000ff'))),
          second.intentId,
        );
        yield* decideOne(world, 'customer-1', 'occurrence-3');
        expect([
          (yield* onlyAttempt(world, first.intentId)).state,
          (yield* onlyAttempt(world, second.intentId)).state,
        ]).toStrictEqual(['NOT_ATTEMPTED', 'UNAVAILABLE']);
        expect(adapter.requests).toHaveLength(0);

        const answer = yield* answerOf(world, evaluated);
        expect(answer.externalCopies).toStrictEqual([]);
        expect(copyPart(answer)).toStrictEqual({ found: [], reason: null, status: 'COMPLETE' });
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the safe scope references of a disclosure (#1670 GOLD)',
  (suite) => {
    suite.effect('carries the declared data categories and the Legal Entity the request was scoped to, as stored', () =>
      Effect.gen(function* declared() {
        const world = yield* setup();
        const legalEntityId = '40000000-0000-4000-8000-000000000001';
        const narrowed = Layer.succeed(ProcessingScopeDeclaration, {
          declare: ({ binding: original }) =>
            Effect.succeed(
              processingScope(original.recipientRef.resourceId, { dataCategoryRefs: ['fixture:contact'] }),
            ),
        });
        const runner = intakeRunnerOver(world.database, Layer.mergeAll(world.portsFor(world.types), narrowed));
        const run = yield* runner.submit(
          world.tenantId,
          communicationRequest({
            bindings: [originalRecipient('customer-1')],
            legalEntityId,
            tenantId: world.tenantId,
          }),
          undefined,
          undefined,
          legalEntityId,
        );
        const { decision } = decided(run);
        const intentId = yield* intentIdAt(decision.kind === 'MESSAGE_INTENTS' ? decision.intents : []);
        const adapter = resendAdapter(providerAnswering(200, { id: 'provider-message-scoped' }));
        yield* stepOver(world, adapter.deployed(variablesOf(senderOf(world.tenantId))), intentId);
        expect(adapter.requests).toHaveLength(1);

        expect(disclosuresOf(yield* answerOf(world, evaluated))).toMatchObject([
          { dataCategoryRefs: ['fixture:contact'], legalEntityId },
        ]);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'another recipient reached through a shared contact is no holder of this subject (#1670 AC-D2)',
  (suite) => {
    suite.effect("lists neither the other recipient's provider, account nor times, and keeps the part open", () =>
      Effect.gen(function* shared() {
        const database = yield* makeRuntimeDatabase();
        const world = yield* intakeWorld(database, {
          recipients: ['customer-1', 'customer-2'],
          types: [nRecipientPolicyType],
        });
        yield* database.withPorts(world.tenantId, (templates) =>
          seedLanguages(templates, ['cs'], { ...baseIdentity, messageType: nRecipientPolicyType.typeId }),
        );
        const run = yield* world.runner.submit(
          world.tenantId,
          communicationRequest({
            bindings: [
              binding(FIXTURE_APPROVER_ROLE, 'customer-1'),
              // the second approver shares the first one's contact point
              binding(FIXTURE_APPROVER_ROLE, 'customer-2', 'contact-customer-1'),
            ],
            purpose: nRecipientPolicyType.purpose,
            tenantId: world.tenantId,
          }),
        );
        expect(decided(run).decision.kind).toBe('MESSAGE_INTENTS');
        const intents = yield* world.read((tx) => tx.select().from(messageIntents));
        const other = yield* Option.match(
          Option.fromNullishOr(intents.find(({ recipientId }) => recipientId === 'customer-2')),
          { onNone: () => Effect.die('the shared recipient has no intent'), onSome: Effect.succeed },
        );
        const adapter = resendAdapter(lostConnection);
        // only the OTHER recipient's message ever left
        yield* stepOver(
          world,
          adapter.deployed(variablesOf(senderOf(world.tenantId))),
          MessageIntentIdSchema.make(other.intentId),
        );
        expect(adapter.requests).toHaveLength(1);

        const lookups = [
          subject('customer-1'),
          {
            _tag: 'CONTACT_REFERENCE',
            lookupRef: 'lookup-contact',
            moduleId: FIXTURE_CONTACT_OWNER,
            resourceId: 'contact-customer-1',
            resourceType: FIXTURE_CONTACT_RESOURCE_TYPE,
          },
        ] as const;
        const answer = yield* coverageOf(world, lookups, evaluated).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.die('not found'), onSome: Effect.succeed })),
        );
        expect(answer.externalCopies).toStrictEqual([]);
        expect(copyPart(answer)).toMatchObject({
          found: [],
          reason: 'CONTENT_OF_OTHER_RECIPIENTS_REACHED_THROUGH_A_SHARED_CONTACT_REFERENCE',
          status: 'PARTIAL',
        });
        // control: the copy exists and is listed for the recipient it belongs to
        const own = yield* coverageOf(world, [subject('customer-2')], evaluated).pipe(
          Effect.flatMap(Option.match({ onNone: () => Effect.die('not found'), onSome: Effect.succeed })),
        );
        expect(own.externalCopies).toMatchObject([{ accountRef: 'account-x' }]);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'holders come from the owners that know them (#1670 AC-D2)',
  (suite) => {
    suite.effect('a supplied relationship closes the direct holder; a subprocessor keeps its own open scope', () =>
      Effect.gen(function* holders() {
        const { world } = yield* submitted(providerAnswering(200, { id: 'provider-message-1' }));
        const direct = yield* answerOf(world, related(ACCOUNT_X));
        expect(direct.externalCopies).toMatchObject([
          { processingRelationshipRef: 'FICTIONAL-relationship-direct', unresolvedHolder: false },
        ]);
        expect(copyPart(direct)).toMatchObject({ reason: null, status: 'COMPLETE' });

        const chain = yield* answerOf(world, {
          ...related(ACCOUNT_X),
          externalRelationships: [
            { processingRelationshipRef: 'FICTIONAL-relationship-direct', providerKey: ACCOUNT_X, validFromMillis: 0 },
            {
              processingRelationshipRef: 'FICTIONAL-relationship-sub',
              providerKey: ACCOUNT_X,
              subprocessor: true,
              validFromMillis: 0,
            },
          ],
        });
        expect(
          chain.externalCopies.map(({ disclosures, processingRelationshipRef }) => [
            processingRelationshipRef,
            (disclosures ?? []).map(({ certainty }) => certainty),
          ]),
        ).toStrictEqual([
          ['FICTIONAL-relationship-direct', ['ACCEPTED']],
          ['FICTIONAL-relationship-sub', ['POSSIBLE']],
        ]);
        expect(copyPart(chain)).toMatchObject({ reason: 'EXTERNAL_PROVIDER_EFFECT_UNKNOWN', status: 'PARTIAL' });
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a linked document stays apart from its Media Asset (#1670 AC-D4, LINK only)',
  (suite) => {
    suite.effect('the copy names the document pin of the message, never the asset or a link', () =>
      Effect.gen(function* linked() {
        const world = yield* documentWorld();
        world.documents.assign('doc-1', assetRef('asset-1'));
        const run = yield* world.runner.submit(
          world.tenantId,
          communicationRequest({
            bindings: [originalRecipient('customer-1')],
            documents: [{ documentId: 'doc-1' }],
            tenantId: world.tenantId,
          }),
        );
        const { decision } = decided(run);
        const intentId = yield* intentIdAt(decision.kind === 'MESSAGE_INTENTS' ? decision.intents : []);
        yield* step(world, handoffDouble(), intentId);

        const answer = yield* answerOf(world, evaluated);
        expect(disclosuresOf(answer)).toMatchObject([
          {
            dataKinds: ['RECIPIENT_ENDPOINT', 'MESSAGE_CONTENT', 'PROVIDER_CORRELATION', 'DOCUMENT_LINK'],
            documentPinRefs: [`communications.core.document-pin:${intentId}:0`],
          },
        ]);
        expect(['asset-1', LINK_CANARY].filter((value) => text(answer.externalCopies).includes(value))).toStrictEqual(
          [],
        );
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'a provider change keeps the former account and what was owed there (#1671)',
  (suite) => {
    suite.effect(
      'A to B: A keeps its possible copy and binding, B is current only for its own, nothing is sent again',
      () =>
        Effect.gen(function* switched() {
          const { adapter: former, attempt, intentId, world } = yield* submitted(lostConnection);
          const bindings = () =>
            world.read((tx) =>
              tx.select().from(deliveryAttemptBindings).where(eq(deliveryAttemptBindings.intentId, intentId)),
            );
          const starts = () =>
            world.database.inTenant(world.tenantId, (transaction) =>
              privacyOwnerCoverageForScope(transaction, operationalScope(world.tenantId)).businessStarts(),
            );
          const boundBefore = yield* bindings();
          const startsBefore = yield* starts();

          const variablesY = variablesOf(
            senderOf(world.tenantId, {
              accountRef: 'account-y',
              apiKey: 're_fictional_y',
              configurationRef: 'sender-y-1',
            }),
          );
          const current = resendAdapter(providerAnswering(200, { id: 'provider-message-2' }));
          const later = yield* decideOne(world, 'customer-1', 'occurrence-after-switch');
          yield* stepOver(world, current.deployed(variablesY), later.intentId);
          // the unanswered attempt is not asked again, neither of the old account nor of the new one
          yield* stepOver(world, current.deployed(variablesY), intentId).pipe(Effect.exit);
          expect([former.requests.length, current.requests.length]).toStrictEqual([1, 1]);
          expect(yield* bindings()).toStrictEqual(boundBefore);

          const currentKey = yield* currentResendProviderKeyOf(world.tenantId, variablesY);
          const rows = yield* rowsOf(world);
          const answer = yield* answerOf(world, {
            ...evaluated,
            currentTransportProviderKey: Option.getOrThrow(currentKey),
          });
          expect(
            answer.externalCopies.map(({ disclosures, holderRef, relationship }) => [
              holderRef,
              relationship,
              (disclosures ?? []).map(({ certainty }) => certainty),
            ]),
          ).toStrictEqual([
            // another account of the same provider: its own closed relationship (T3-39)
            [`step-22-provider:${ACCOUNT_X}`, 'PRIOR_ACCOUNT_SAME_PROVIDER', ['POSSIBLE']],
            [`step-22-provider:${ACCOUNT_Y}`, 'CURRENT_TRANSPORT', ['ACCEPTED']],
          ]);
          // the former account cannot be reached any more: still open, never completed or absent
          expect(copyPart(answer)).toMatchObject({ reason: 'EXTERNAL_PROVIDER_EFFECT_UNKNOWN', status: 'PARTIAL' });
          expect(copyPart(answer).found).toContain(disclosureRef(attempt.attemptId));
          expect(answer.ownerMutationBoundary).toBe('NO_AUTOMATIC_OR_DESTRUCTIVE_OWNER_OPERATION');
          expect(snapshotChanges(rows, yield* rowsOf(world))).toStrictEqual([]);
          // the retention start of the former copy is the original handoff and does not move with the switch
          const startsAfter = yield* starts();
          for (const start of startsBefore) {
            expect(startsAfter).toContainEqual(start);
          }
          expect(startsAfter.filter(({ contentRef }) => contentRef === disclosureRef(attempt.attemptId))).toStrictEqual(
            [
              {
                category: 'PROVIDER_COPY_WORKING_COPY_PROTECTION',
                contentRef: disclosureRef(attempt.attemptId),
                startAt: DateTime.makeUnsafe(attempt.preparedAt),
              },
            ],
          );
        }),
    );

    suite.effect('another credential or sender configuration of the same account is the same holder', () =>
      Effect.gen(function* rotated() {
        const { world } = yield* submitted(providerAnswering(200, { id: 'provider-message-1' }));
        const rotatedVariables = variablesOf(
          senderOf(world.tenantId, { apiKey: 're_fictional_rotated', configurationRef: 'sender-x-2' }),
        );
        const rotatedAdapter = resendAdapter(providerAnswering(200, { id: 'provider-message-2' }));
        const later = yield* decideOne(world, 'customer-1', 'occurrence-after-rotation');
        yield* stepOver(world, rotatedAdapter.deployed(rotatedVariables), later.intentId);

        const currentKey = yield* currentResendProviderKeyOf(world.tenantId, rotatedVariables);
        const answer = yield* answerOf(world, {
          ...evaluated,
          currentTransportProviderKey: Option.getOrThrow(currentKey),
        });
        expect(answer.externalCopies).toMatchObject([
          {
            disclosures: [{ configurationRef: 'sender-x-1' }, { configurationRef: 'sender-x-2' }],
            holderRef: `step-22-provider:${ACCOUNT_X}`,
            relationship: 'CURRENT_TRANSPORT',
          },
        ]);
      }),
    );
  },
);
