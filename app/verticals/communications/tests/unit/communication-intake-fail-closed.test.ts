import {
  CommunicationPurposeKeySchema,
  CommunicationResourceRefSchema,
} from '@app/communications-contracts/communication-request';
import { ObservationTenantIdSchema } from '@app/communications-contracts/message-handoff';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Exit, Layer, Option, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { DeliveryAttemptIdSchema, MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { OutboxPayloadSchema } from '../../shared/outbox/communications-core-message-intent-prepared-v1.ts';
import {
  communicationsProductionOwnerPortsLive,
  communicationsWorkerOwnerPortsLive,
} from '../../src/composition/owner-ports.ts';
import { CommunicationDecisionService } from '../../src/domain/catalog/decision-service.ts';
import {
  AudienceSlotKeySchema,
  MessageTypeIdSchema,
  RecipientRoleSchema,
} from '../../src/domain/catalog/vocabulary.ts';
import { MessageHandoff, unavailableMessageHandoffLayer } from '../../src/domain/handoff/message-handoff.ts';
import { ProtectedRelease } from '../../src/domain/handoff/protected-release.ts';
import { ProtectedReleaseUnavailable } from '../../src/domain/handoff/protected-release-errors.ts';
import { MessageTypeCatalog, productionCatalogLayer } from '../../src/domain/intake/message-type-catalog.ts';
import {
  notEstablishedRecipientLanguageLayer,
  RecipientLanguageAuthority,
} from '../../src/domain/intake/recipient-language.ts';
import {
  ProcessingScopeDeclaration,
  sourceDeclaredProcessingScopeLayer,
} from '../../src/domain/intake/scope-declaration.ts';
import {
  SourceOccurrenceAuthority,
  unavailableSourceOccurrenceAuthorityLayer,
} from '../../src/domain/intake/source-authority.ts';
import { assessPrivacyEligibility, PrivacyAssessment } from '../../src/domain/privacy/assess-privacy.ts';
import {
  ProcessingEligibilityGate,
  ProcessingEligibilityVerdict,
  unavailableProcessingEligibilityGateLayer,
} from '../../src/domain/privacy/eligibility-gate.ts';
import type { ProcessingEligibilityQuery } from '../../src/domain/privacy/eligibility-gate.ts';
import { assessRecipients } from '../../src/domain/recipient/assess-recipients.ts';
import { unavailableRecipientCurrentGateLayer } from '../../src/domain/recipient/current-gate.ts';
import { RecipientAssessment } from '../../src/domain/recipient/recipient-assessment.ts';
import {
  privacyProcessingEligibilityGateOver,
  privacyQuestionOf,
} from '../../src/integrations/privacy-eligibility-gate.ts';
import { languagePolicyPortOverRoutines } from '../../src/persistence/snapshot-ports.ts';
import { readLanguagePolicySnapshot } from '../../src/services/language-policy-domain.service.ts';
import { pinOf } from '../support/language-fixtures.ts';
import { fixtureRequest, fixtureType } from './support/catalog-fixtures.ts';
import { communicationRequest } from '../support/intake-fixtures.ts';
import { FIXTURE_INTENDED_USE, fixtureBindingRef, processingScope } from './support/privacy-fixtures.ts';
import { binding, fixtureScope } from './support/recipient-fixtures.ts';

/**
 * The production composition fails closed wherever no owner publishes the fact yet, and the pieces that cross an owner
 * boundary say exactly what they ask. Every owner here is a labelled test stand-in.
 */

const failingInvoker = { invoke: () => Effect.die('the routine is not reachable') };
const invokerReturning = (rows: readonly { readonly result: unknown }[]) => ({ invoke: () => Effect.succeed(rows) });

const snapshotOf = (invoker: Parameters<typeof languagePolicyPortOverRoutines>[0]) =>
  readLanguagePolicySnapshot(languagePolicyPortOverRoutines(invoker));

describe('Language mode snapshot over its routine (own sub-transaction)', () => {
  it.effect('reads an own choice, a proven absence and an unreadable setting as three different facts', () =>
    Effect.gen(function* snapshots() {
      const own = yield* snapshotOf(
        invokerReturning([
          {
            result: {
              kind: 'own',
              mode: 'A',
              policyVersionId: '00000000-0000-4000-8000-0000000000f1',
              setAt: '2026-11-19T10:00:00.000Z',
              setByPrincipalId: '00000000-0000-4000-8000-0000000000b1',
              versionNumber: 2,
            },
          },
        ]),
      );
      expect(own).toMatchObject({ kind: 'effective', mode: 'A', policy: { source: 'tenant', versionNumber: 2 } });
      expect(yield* snapshotOf(invokerReturning([{ result: { kind: 'none' } }]))).toMatchObject({
        kind: 'effective',
        mode: 'B',
        policy: { source: 'platform-default' },
      });
      // fail closed: an unreadable setting is never replaced by the platform default
      expect(yield* snapshotOf(invokerReturning([{ result: { kind: 'unreadable' } }]))).toEqual({ kind: 'unreadable' });
      expect(yield* snapshotOf(invokerReturning([{ result: { kind: 'nonsense' } }]))).toEqual({ kind: 'unreadable' });
      expect(yield* snapshotOf(invokerReturning([]))).toEqual({ kind: 'unreadable' });
    }),
  );

  it.effect('is read-only: it refuses to append a version', () =>
    Effect.gen(function* readOnly() {
      const port = languagePolicyPortOverRoutines(failingInvoker);
      const exit = yield* Effect.exit(
        port.append({
          actionInvocationId: '00000000-0000-4000-8000-0000000000a1',
          mode: 'A',
          principalId: '00000000-0000-4000-8000-0000000000b1',
          setAt: DateTime.makeUnsafe('2026-11-19T10:00:00Z'),
        }),
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(Exit.isFailure(exit)).toBe(true);
    }),
  );
});

describe('The production composition fails closed (#1401)', () => {
  it.effect('approves only the three Portal Auth types, so every other purpose is an unknown purpose', () =>
    Effect.gen(function* emptyCatalog() {
      const catalog = yield* MessageTypeCatalog;
      const evaluator = yield* CommunicationDecisionService;
      const request = fixtureRequest();
      expect(Option.isNone(catalog.byPurpose(request.purpose))).toBe(true);
      const decision = yield* evaluator.decide(request, {
        recipients: [],
        source: {
          latestRevision: 1,
          occurrenceId: request.occurrence.occurrenceId,
          state: fixtureType().eligibleSourceStates[0],
          tenantId: request.tenantId,
        },
      });
      expect(decision.outcome).toMatchObject({ reason: 'UNKNOWN_PURPOSE' });
    }).pipe(Effect.provide(productionCatalogLayer)),
  );

  it.effect(
    'has no source facts, no Privacy scope declaration and no trusted language: each says so and allows nothing',
    () =>
      Effect.gen(function* unavailableOwners() {
        const request = fixtureRequest();
        const source = yield* (yield* SourceOccurrenceAuthority)
          .read(request)
          .pipe(Effect.match({ onFailure: ({ reason }) => reason, onSuccess: () => 'ALLOWED' }));
        expect(source).toBe('OWNER_UNAVAILABLE');
        const scope = yield* (yield* ProcessingScopeDeclaration)
          .declare({
            binding: binding('original-recipient', 'r-1'),
            request,
            slotKey: AudienceSlotKeySchema.make('primary'),
            // the source published no Privacy references about its recipient
            sourceRecipients: communicationRequest({ bindings: [binding('original-recipient', 'r-1')] })
              .originalRecipients,
            type: fixtureType(),
          })
          .pipe(Effect.match({ onFailure: ({ reason }) => reason, onSuccess: () => 'DECLARED' }));
        expect(scope).toBe('NO_DECLARATION');
        const language = yield* (yield* RecipientLanguageAuthority).languageOf(binding('original-recipient', 'r-1'));
        expect(language).toEqual({ kind: 'not-established' });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            unavailableSourceOccurrenceAuthorityLayer,
            sourceDeclaredProcessingScopeLayer,
            notEstablishedRecipientLanguageLayer,
          ),
        ),
      ),
  );

  it.effect('has gates that deny by default: the recipient and the Privacy owner are unavailable, never allowed', () =>
    Effect.gen(function* gates() {
      const type = fixtureType();
      const [evaluated] = yield* assessRecipients({
        bindings: [binding('original-recipient', 'r-1')],
        request: fixtureRequest(),
        scope: fixtureScope(),
        type,
      });
      expect(
        RecipientAssessment.$is('SourceUnavailable')(
          evaluated?.assessment ??
            RecipientAssessment.RecipientUnresolved({
              reason: 'ORIGINAL_CONTACT_NOT_EVIDENCED',
              subject: { binding: binding('x', 'y'), slotKey: AudienceSlotKeySchema.make('primary') },
            }),
        ),
      ).toBe(true);
      const query: ProcessingEligibilityQuery = {
        occurrence: fixtureRequest().occurrence,
        recipient: {
          recipientRef: binding('original-recipient', 'r-1').recipientRef,
          role: RecipientRoleSchema.make('original-recipient'),
        },
        scope: processingScope('r-1'),
        sourceModule: fixtureRequest().source.moduleKey,
        tenantId: fixtureRequest().tenantId,
        typeId: MessageTypeIdSchema.make('fixture.single-message'),
      };
      expect(PrivacyAssessment.$is('Unavailable')(yield* assessPrivacyEligibility(query))).toBe(true);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          unavailableRecipientCurrentGateLayer({ checkTimeout: '1 second' }),
          unavailableProcessingEligibilityGateLayer({ checkTimeout: '1 second' }),
        ),
      ),
    ),
  );

  for (const [name, composition] of [
    ['the explicit unavailable adapter', unavailableMessageHandoffLayer],
    // [#1619] the production worker is composed with the real adapter, which finds no provider variable here
    ['what the production worker is composed with', communicationsWorkerOwnerPortsLive],
  ] as const) {
    it.effect(`the handoff port of ${name} answers that nothing was submitted, never "accepted"`, () =>
      Effect.gen(function* handoff() {
        const port = yield* MessageHandoff;
        const attemptId = DeliveryAttemptIdSchema.make('00000000-0000-4000-8000-0000000000e1');
        const intentId = MessageIntentIdSchema.make('00000000-0000-4000-8000-0000000000e2');
        const tenantId = ObservationTenantIdSchema.make(fixtureRequest().tenantId);
        const bound = yield* port.bind({
          attemptId,
          channel: 'email',
          documents: [],
          intentId,
          purpose: CommunicationPurposeKeySchema.make('fixture.single'),
          recipientRef: Schema.decodeSync(CommunicationResourceRefSchema)({
            moduleId: 'fixture.party',
            resourceId: 'r-1',
            resourceType: 'fixture.recipient',
          }),
          recipientRole: binding('original-recipient', 'r-1').role,
          subject: Redacted.make('[FICTIONAL] subject'),
          template: {
            contentDigest: 'fixture-digest',
            language: 'cs',
            revisionId: pinOf('cs').revisionId,
            revisionNumber: 1,
          },
          tenantId,
          text: Redacted.make('[FICTIONAL] text'),
          to: Redacted.make('x@example.test'),
          typeId: 'fixture.single-message',
        });
        expect(bound).toEqual({
          kind: 'NOT_SUBMITTED',
          result: {
            attemptId,
            intentId,
            outcome: { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' },
            tenantId,
          },
        });
      }).pipe(Effect.provide(composition), Effect.provide(NodeCrypto.layer), Effect.provide(FetchHttpClient.layer)),
    );
  }

  it.effect(
    'the production worker has no release owner: every release is unavailable, so nothing is prepared (#1617)',
    () =>
      Effect.gen(function* release() {
        const port = yield* ProtectedRelease;
        const failure = yield* Effect.flip(
          port.release({
            binding: { attemptId: 'a', intentId: 'i', templateContentDigest: 'd' },
            boundEndpoint: {
              channel: 'email',
              contactRef: binding('original-recipient', 'r-1').recipientRef,
              mask: 'x***',
            },
            occurrence: fixtureRequest().occurrence,
            ownerSlots: [],
            ownerValueNames: [],
            purpose: fixtureRequest().purpose,
            recipientRef: binding('original-recipient', 'r-1').recipientRef,
            recipientScope: fixtureScope(),
            sourceModule: fixtureRequest().source.moduleKey,
            tenantId: fixtureRequest().tenantId,
            typeId: MessageTypeIdSchema.make('fixture.single-message'),
          }),
        );
        expect(failure).toBeInstanceOf(ProtectedReleaseUnavailable);
      }).pipe(
        Effect.provide(communicationsWorkerOwnerPortsLive),
        Effect.provide(NodeCrypto.layer),
        Effect.provide(FetchHttpClient.layer),
      ),
  );

  it('composes the production ports without a provider adapter, an EmailDeliveryService or a real recipient owner', () => {
    expect(communicationsProductionOwnerPortsLive).toBeDefined();
  });
});

const queryOf = (scope: ProcessingEligibilityQuery['scope']): ProcessingEligibilityQuery => ({
  occurrence: fixtureRequest().occurrence,
  recipient: {
    recipientRef: binding('original-recipient', 'customer-1').recipientRef,
    role: RecipientRoleSchema.make('original-recipient'),
  },
  scope,
  sourceModule: fixtureRequest().source.moduleKey,
  tenantId: fixtureRequest().tenantId,
  typeId: MessageTypeIdSchema.make('fixture.single-message'),
});

describe('The Privacy question asked for one declared scope', () => {
  it.effect(
    'names the Communications consumer, the intended use, the binding and the message facts, and nothing else',
    () =>
      Effect.gen(function* request() {
        const scope = processingScope('customer-1');
        const asked = yield* privacyQuestionOf(queryOf(scope), fixtureBindingRef('customer-1'));
        expect(asked.request).toEqual({
          bindingRef: fixtureBindingRef('customer-1'),
          channel: 'email',
          consumerModuleId: 'communications.core',
          intendedUse: FIXTURE_INTENDED_USE,
          recipientRef: scope.recipient,
          sourcePurposeRef: scope.catalogPurposeRef,
        });
        // no controller, activity, purpose version, legal basis or address is put to Privacy: Privacy resolves them
        expect(Object.keys(asked.request).toSorted((left, right) => left.localeCompare(right))).toEqual([
          'bindingRef',
          'channel',
          'consumerModuleId',
          'intendedUse',
          'recipientRef',
          'sourcePurposeRef',
        ]);
      }),
  );

  it.effect('never asks Privacy about a source record or a Party target: the context is not supported', () =>
    Effect.gen(function* unsupported() {
      const asked: unknown[] = [];
      const gate = privacyProcessingEligibilityGateOver({ checkTimeout: '1 second' }, (question) =>
        Effect.sync(() => {
          asked.push(question);
          return {};
        }),
      );
      for (const subject of [
        {
          kind: 'PARTY_TARGET',
          partyRef: { moduleId: 'party.registry', resourceId: 'party-1', resourceType: 'party.registry.party' },
        },
        {
          kind: 'SOURCE_ASSERTED',
          source: {
            issuer: 'fixture:auth',
            namespace: 'fixture-occurrences',
            occurrenceId: 'fixture-occurrence',
            recordId: 'fixture-record',
            recordType: 'fixture-verification',
            routeRef: 'fixture:route',
          },
        },
      ]) {
        const verdict = yield* Effect.flatMap(Effect.service(ProcessingEligibilityGate), (service) =>
          service.check(queryOf(processingScope('customer-1', { subject }))),
        ).pipe(Effect.provide(gate));
        expect(verdict).toEqual(ProcessingEligibilityVerdict.Indeterminate({ cause: 'CONTEXT_NOT_SUPPORTED' }));
      }
      expect(asked).toEqual([]);
    }),
  );
});

describe('The self-outbox payload', () => {
  it('carries the identities of the intent and its request only: no recipient, address, language or secret', () => {
    expect(Object.keys(OutboxPayloadSchema.fields).toSorted((left, right) => left.localeCompare(right))).toEqual([
      'intentId',
      'requestId',
    ]);
  });
});
