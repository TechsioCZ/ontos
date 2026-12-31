import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Reactivity } from 'effect/reactivity';
import { getActionServiceFactory, installOperationalScope } from '@app/core-runtime/testing/actions';
import { randomBytes } from 'node:crypto';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { Context, DateTime, Effect, Exit, Layer, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import {
  AssortmentCommitmentConfirmationPayloadSchema,
  AssortmentCommitmentConfirmationUnavailable,
} from '../../shared/domain/commitment-confirmation.ts';
import { AssortmentConsumerDecisionEvidenceReferenceSchema } from '../../shared/domain/consumer-evidence.ts';
import type {
  AssortmentCommitmentConfirmationPayload,
  AssortmentCommitmentConfirmationResult,
} from '../../shared/domain/commitment-confirmation.ts';
import {
  AssortmentCandidateSchema,
  AssortmentCatalogSelectionSchema,
  AssortmentDecisionSubjectSchema,
  AssortmentDependencyFailureError,
  AssortmentGuestPurchaseContextSchema,
  AssortmentOwnerModuleIdSchema,
  AssortmentOwnerResourceRefSchema,
  AssortmentTrustedCommerceContextSchema,
} from '../../shared/domain/decision-contracts.ts';
import type {
  AssortmentCandidate,
  AssortmentDecisionSubject,
  AssortmentOwnerResourceRef,
  AssortmentPurchaseConstituent,
} from '../../shared/domain/decision-contracts.ts';
import {
  ASSORTMENT_ORDINARY_CANDIDATE_SET,
  AssortmentCompleteDecisionSetV1Schema,
  AssortmentCompleteOrdinaryCandidateSetV1Schema,
} from '../../shared/domain/decision-set-query.ts';
import {
  AssortmentPurchaseEvaluationRequestSchema,
  makeAssortmentDecisionEvaluation,
} from '../../shared/domain/ports/decision-evaluation.ts';
import type {
  AssortmentDecisionEvidenceStore,
  AssortmentOwnedPurchaseConstituentDecision,
} from '../../shared/domain/ports/decision-evaluation.ts';
import {
  AssortmentCatalogSelectionResolutionSchema,
  AssortmentOwnerEvidence,
  AssortmentSetCompositionResolutionSchema,
  makeUnavailableAssortmentOwnerEvidencePort,
} from '../../shared/domain/ports/owner-evidence.ts';
import type { AssortmentOwnerEvidencePort } from '../../shared/domain/ports/owner-evidence.ts';
import { makeAssortmentCommitmentConfirmationEvaluation } from '../../src/services/assortment-commitment-confirmation-evaluation.ts';
import {
  makeAssortmentCommitmentConfirmationService,
  makeAssortmentCommitmentConfirmationVerifier,
  validateAssortmentCommitmentConfirmation,
} from '../../src/services/assortment-commitment-confirmation.service.ts';
import type { AssortmentCommitmentConfirmationRepository } from '../../src/services/assortment-commitment-confirmation.service.ts';
import { issueAssortmentCommitmentConfirmationAction } from '../../src/actions/issue-assortment-commitment-confirmation.action.ts';
import { assortmentDecisionEvidenceStoreFromInsert } from '../../src/services/decision-evidence.repository.ts';
import type {
  AssortmentDecisionEvidenceInsert,
  AssortmentPersistedDecisionEvidence,
} from '../../src/services/decision-evidence.repository.ts';
import {
  AssortmentPurchaseDecisionSets,
  makeAssortmentPurchaseDecisionSource,
} from '../../src/services/purchase-decision-source.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '018f8b4e-35a2-7b51-8d56-91a4f37d6a11';
const sellerId = '10000000-0000-4000-8000-000000000001';
const otherSellerId = '10000000-0000-4000-8000-000000000002';
const decidedAt = '2026-09-22T10:00:00.000Z';
const confirmedAt = '2026-09-22T10:02:00.000Z';

const ref = (moduleId: string, resourceType: string, resourceId: string, nextTenantId = tenantId) =>
  Schema.decodeUnknownSync(AssortmentOwnerResourceRefSchema)({
    moduleId,
    resourceId,
    resourceType,
    tenantId: nextTenantId,
  });
const catalogRef = (resourceType: string, resourceId: string) => ref('catalog.owner', resourceType, resourceId);
const channelRef = ref('commerce.channel', 'commerce.channel', 'web');
const sellingLegalEntityRef = ref('commerce.legal-entity', 'commerce.legal-entity', sellerId);
const productRef = catalogRef('catalog.product', 'product-1');
const trustedContextRef = ref('commerce.gateway', 'commerce.gateway.trusted-context', 'context-1');
const attemptRef = ref('commerce.order', 'commerce.order.commitment-attempt', 'attempt-1');
const meaningRef = ref('commerce.order', 'commerce.order.acceptance-bundle', 'bundle-1');

const subjectOf = (value: typeof AssortmentDecisionSubjectSchema.Encoded): AssortmentDecisionSubject =>
  Schema.decodeUnknownSync(Schema.toType(AssortmentDecisionSubjectSchema))(value);
const guestSubject = subjectOf({
  guestEvidence: {
    evidenceRef: ref('commerce.assortment', 'commerce.assortment.guest-browse-context', 'guest-1'),
    ownerModuleId: 'commerce.assortment',
  },
  kind: 'GUEST_PURCHASE_CONTEXT',
});
const otherGuest = Schema.decodeUnknownSync(AssortmentGuestPurchaseContextSchema)({
  guestEvidence: {
    evidenceRef: ref('commerce.assortment', 'commerce.assortment.guest-browse-context', 'guest-2'),
    ownerModuleId: 'commerce.assortment',
  },
  kind: 'GUEST_PURCHASE_CONTEXT',
});
const counterpartyPurchasing = {
  counterpartyRef: ref('party.registry', 'party.registry.counterparty', '20000000-0000-4000-8000-000000000002'),
  kind: 'COUNTERPARTY',
} as const;
const counterpartySubject = subjectOf({ kind: 'IDENTIFIED', subject: counterpartyPurchasing });

const atomic = (variantId: string) =>
  Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
    configuration: { kind: 'NONE' },
    productRef,
    variantKind: 'ATOMIC',
    variantRef: catalogRef('catalog.variant', variantId),
  });
const compositionRevision = (revision: string) => ({
  ownerModuleId: 'catalog.owner' as const,
  revision,
  sourceRef: catalogRef('catalog.set-composition-revision', revision),
});
const setSelection = Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
  configuration: { kind: 'NONE' },
  productRef,
  setCompositionRevision: compositionRevision('composition-r1'),
  variantKind: 'SET',
  variantRef: catalogRef('catalog.variant', 'set-variant'),
});
const component = (variantId: string) => ({ catalogSelection: atomic(variantId), role: 'REQUIRED_COMPONENT' as const });
const setComposition = (revision = 'composition-r1') => ({
  requiredComponents: [component('component-a'), component('component-b')],
  setCompositionRevision: compositionRevision(revision),
});

let counter = 0;
const candidate = (variantId: string | undefined, effect: 'ALLOW' | 'DENY'): AssortmentCandidate => {
  counter += 1;
  return Schema.decodeUnknownSync(AssortmentCandidateSchema)({
    audience: { kind: 'SHARED' },
    bindingRef: ref('commerce.assortment', 'commerce.assortment.applicability-binding', `binding-${counter}`),
    commercialScope: { channelRef, sellingLegalEntityRef },
    decisionPurpose: 'PURCHASE',
    effect,
    ruleRevision: {
      ownerModuleId: 'commerce.assortment',
      revision: `r${counter}`,
      sourceRef: ref('commerce.assortment', 'commerce.assortment.rule-revision', `revision-${counter}`),
    },
    selector:
      variantId === undefined
        ? { kind: 'ALL' }
        : { kind: 'VARIANT', variantRef: catalogRef('catalog.variant', variantId) },
  });
};
const allow = (variantId?: string) => candidate(variantId, 'ALLOW');
const deny = (variantId?: string) => candidate(variantId, 'DENY');

const proof = (resourceId: string) => ({
  evidenceRef: ref('commerce.assortment', 'commerce.assortment.decision-set', resourceId),
  ownerModuleId: 'commerce.assortment',
});

const dependencyFailure = () =>
  new AssortmentDependencyFailureError({
    code: 'DEPENDENCY_FAILURE',
    ownerModuleId: AssortmentOwnerModuleIdSchema.make('catalog.owner'),
    retryable: true,
    safeReasonCode: 'DEPENDENCY_UNAVAILABLE',
  });

const scopeOf = (legalEntityId = sellerId) => ({
  authMethod: 'session' as const,
  correlationId: 'confirmation-correlation',
  legalEntityId,
  principalId: '30000000-0000-4000-8000-000000000001',
  tenantId,
});

/**
 * One owner world: Assortment's own decision sets (whose rules a test may change between the recorded decision and the
 * Confirmation), the other owners' evidence and the Decision Evidence ledger, all shared by both moments.
 */
const world = (subject: AssortmentDecisionSubject, rules: Record<string, readonly AssortmentCandidate[]>) => {
  const state = { compositionRevision: 'composition-r1', rules };
  const sets = AssortmentPurchaseDecisionSets.of({
    boundaries: (query) => {
      const set = Schema.decodeUnknownSync(Schema.toType(AssortmentCompleteDecisionSetV1Schema))({
        boundaries: [],
        completeness: {
          evidence: {
            predicate: 'all current Closed Assortment Boundaries for this exact decision',
            proof: proof('boundary-proof'),
            scope: 'commerce.assortment.applicable-boundaries',
            state: 'COMPLETE',
          },
          scope: {
            commercialScope: { channelRef, sellingLegalEntityRef },
            decisionPurpose: 'PURCHASE',
            kind: 'APPLICABLE_CLOSED_BOUNDARIES',
            operationTime: query.operationTime,
            subject: query.subject,
            tenantId,
          },
        },
        kind: 'COMPLETE_BOUNDARY_SET',
        query,
        version: 1,
      });
      return set.kind === 'COMPLETE_BOUNDARY_SET' ? Effect.succeed(set) : Effect.fail(dependencyFailure());
    },
    candidates: (query) => {
      const variantId = query.target.kind === 'CATALOG_SELECTION' ? query.target.selection.variantRef.resourceId : '';
      const rows = state.rules[variantId] ?? [];
      return Effect.succeed(
        Schema.decodeUnknownSync(Schema.toType(AssortmentCompleteOrdinaryCandidateSetV1Schema))({
          candidates: rows,
          completeness: {
            evidence: { ...ASSORTMENT_ORDINARY_CANDIDATE_SET, proof: proof('ordinary-proof'), state: 'COMPLETE' },
            scope: {
              commercialScope: { channelRef, sellingLegalEntityRef },
              decisionPurpose: 'PURCHASE',
              kind: 'ORDINARY_CANDIDATES',
              operationTime: query.operationTime,
              subject: query.subject,
              target: query.target,
              tenantId,
            },
          },
          factCurrentness: rows.flatMap((row) =>
            [row.bindingRef, row.ruleRevision.sourceRef].map((factRef) => ({
              factRef,
              proof: proof(`fact-${factRef.resourceId}`),
              state: 'CURRENT' as const,
            })),
          ),
          kind: 'COMPLETE_ORDINARY_CANDIDATE_SET',
          query,
          version: 1,
        }),
      );
    },
  });
  const ownerEvidence: AssortmentOwnerEvidencePort = {
    ...makeUnavailableAssortmentOwnerEvidencePort(),
    resolveCatalogSelection: ({ selection }) =>
      Effect.succeed(
        Schema.decodeUnknownSync(AssortmentCatalogSelectionResolutionSchema)({
          selection,
          source: {
            evidenceRef: catalogRef('catalog.selection-evidence', 'evidence-selection'),
            ownerModuleId: 'catalog.owner',
          },
        }),
      ),
    resolveGuestPurchaseContext: () =>
      subject.kind === 'GUEST_PURCHASE_CONTEXT' ? Effect.succeed(subject) : Effect.fail(dependencyFailure()),
    resolveSetComposition: () =>
      Effect.succeed(
        Schema.decodeUnknownSync(AssortmentSetCompositionResolutionSchema)({
          composition: setComposition(state.compositionRevision),
          source: {
            evidenceRef: catalogRef('catalog.set-composition-evidence', `evidence-${state.compositionRevision}`),
            ownerModuleId: 'catalog.owner',
            sourceRevision: compositionRevision(state.compositionRevision),
          },
        }),
      ),
    resolveSubject: () => Effect.succeed(subject),
    resolveTrustedCommerceContext: () =>
      Effect.succeed(
        Schema.decodeUnknownSync(AssortmentTrustedCommerceContextSchema)({
          channelRef,
          operationTime: decidedAt,
          sellingLegalEntityRef,
          tenantId,
        }),
      ),
  };
  const environmentWith = (port: AssortmentOwnerEvidencePort) =>
    Context.make(AssortmentOwnerEvidence, port).pipe(Context.add(AssortmentPurchaseDecisionSets, sets));
  const ledger = new Map<string, AssortmentOwnedPurchaseConstituentDecision>();
  const evidenceStore: AssortmentDecisionEvidenceStore = {
    persist: (input) => {
      const resourceId = `${String(ledger.size + 1).padStart(8, '0')}-0000-4000-8000-000000000000`;
      if (input.request.decisionPurpose === 'PURCHASE' && 'constituent' in input) {
        ledger.set(resourceId, input);
      }
      return Effect.succeed(
        Schema.decodeUnknownSync(AssortmentConsumerDecisionEvidenceReferenceSchema)({
          evidenceRef: {
            moduleId: 'commerce.assortment',
            resourceId,
            resourceType: 'commerce.assortment.decision-evidence',
            tenantId,
          },
          ownerModuleId: 'commerce.assortment',
        }),
      );
    },
  };
  const resolveDecisionEvidence = (reference: AssortmentOwnerResourceRef) => {
    const recorded = ledger.get(reference.resourceId);
    const { decision } = recorded ?? {};
    return recorded === undefined || decision === undefined || decision.outcome === 'INDETERMINATE'
      ? Effect.fail(dependencyFailure())
      : Effect.succeed<AssortmentPersistedDecisionEvidence>({
          evidence: decision.evidence,
          outcome: decision.outcome,
          request: recorded.request,
        });
  };
  /** The recorded PURCHASE decision of one Selection, as the first hop records it at `decidedAt`. */
  const record = (selection: ReturnType<typeof atomic>, withComposition?: ReturnType<typeof setComposition>) => {
    const base = {
      constituent: { catalogSelection: selection, role: 'TOP_LEVEL' },
      decisionPurpose: 'PURCHASE',
      subject,
      trustedContextRef,
    } as const;
    return makeAssortmentDecisionEvaluation({
      evidenceStore,
      source: makeAssortmentPurchaseDecisionSource(environmentWith(ownerEvidence)),
    }).evaluatePurchase(
      Schema.decodeUnknownSync(AssortmentPurchaseEvaluationRequestSchema)(
        withComposition === undefined ? base : { ...base, setComposition: withComposition },
      ),
      { correlationId: 'decision-correlation', legalEntityId: sellerId, principalId: 'principal-1', tenantId },
    );
  };
  const issued: AssortmentCommitmentConfirmationResult[] = [];
  const repository: AssortmentCommitmentConfirmationRepository = {
    persist: (_payload, result) =>
      Effect.sync(() => {
        issued.push(result);
        return result;
      }),
  };
  const evaluation = (port: AssortmentOwnerEvidencePort = ownerEvidence) =>
    makeAssortmentCommitmentConfirmationEvaluation({ environment: environmentWith(port), resolveDecisionEvidence });
  const issuer = (port: AssortmentOwnerEvidencePort = ownerEvidence) =>
    makeAssortmentCommitmentConfirmationService(scopeOf(), evaluation(port), repository);
  const verifier = makeAssortmentCommitmentConfirmationVerifier(scopeOf(), (confirmationRef) =>
    Effect.succeed(
      Option.fromUndefinedOr(issued.find((item) => item.confirmationRef.resourceId === confirmationRef.resourceId)),
    ),
  );
  return { evaluation, issued, issuer, ledger, ownerEvidence, record, state, verifier };
};

type RecordedConstituent = NonNullable<
  Effect.Success<ReturnType<ReturnType<typeof world>['record']>>['consumerEvidence']
>['evaluatedConstituents'][number];
type RecordedEvidence = Extract<RecordedConstituent, { readonly decisionEvidence: unknown }>;

const evidenceOf = (
  recorded: Effect.Success<ReturnType<ReturnType<typeof world>['record']>>,
  constituent: AssortmentPurchaseConstituent,
): RecordedEvidence => {
  const found = recorded.consumerEvidence?.evaluatedConstituents.find(
    (item): item is RecordedEvidence =>
      'decisionEvidence' in item &&
      item.constituent.role === constituent.role &&
      item.constituent.catalogSelection.variantRef.resourceId === constituent.catalogSelection.variantRef.resourceId,
  );
  if (found === undefined) {
    throw new Error('the recorded decision has no evidence for this constituent');
  }
  return found;
};

const payloadFor = (
  evidence: RecordedEvidence,
  selected: AssortmentCandidate,
  constituent: AssortmentPurchaseConstituent = evidence.constituent,
): AssortmentCommitmentConfirmationPayload =>
  Schema.decodeUnknownSync(AssortmentCommitmentConfirmationPayloadSchema)({
    attemptRef,
    candidate: selected,
    constituent,
    decisionEvidenceRef: evidence.decisionEvidence,
    prospectivePurchaseMeaningRef: meaningRef,
  });

const metadata = (actionInvocationId: string) => ({
  actionInvocationId,
  actorPrincipalId: scopeOf().principalId,
});

const at = (instant: string) => TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(instant)));

const failureTag = <A, E extends { readonly _tag: string }>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit))?._tag : undefined;

const topLevel = (variantId: string) => ({ catalogSelection: atomic(variantId), role: 'TOP_LEVEL' as const });

it.effect('confirms a recorded single-product decision from a new Current owner evaluation', () =>
  Effect.gen(function* confirmsSingle() {
    const exact = allow('variant-1');
    // A rule of another variant is in the complete set but is not a participating Candidate of this decision.
    const owners = world(counterpartySubject, { 'variant-1': [allow(), exact, deny('variant-9')] });
    yield* at(decidedAt);
    const recorded = yield* owners.record(atomic('variant-1'));
    expect(recorded.consumerEvidence?.composedOutcome).toBe('ELIGIBLE');
    yield* at(confirmedAt);
    const confirmation = yield* owners
      .issuer()
      .issue(payloadFor(evidenceOf(recorded, topLevel('variant-1')), exact), metadata('invocation-single'));
    expect(DateTime.formatIso(confirmation.issuedAt)).toBe(confirmedAt);
    expect(DateTime.toEpochMillis(confirmation.expiresAt) - DateTime.toEpochMillis(confirmation.issuedAt)).toBe(30_000);
    expect(confirmation.candidate).toEqual(exact);
    expect(confirmation.attemptRef).toEqual(attemptRef);
    expect(owners.issued).toHaveLength(1);
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(randomBytes)), withStandInDatabaseClock),
);

it.effect('the registered Action refuses a stored ELIGIBLE decision without current owner authority', () =>
  Effect.gen(function* missingAuthority() {
    const exact = allow('variant-1');
    const owners = world(guestSubject, { 'variant-1': [exact] });
    yield* at(decidedAt);
    const payload = payloadFor(evidenceOf(yield* owners.record(atomic('variant-1')), topLevel('variant-1')), exact);
    const id = payload.decisionEvidenceRef.evidenceRef.resourceId;
    const recorded = yield* Effect.fromOption(Option.fromUndefinedOr(owners.ledger.get(id)));
    const rows: AssortmentDecisionEvidenceInsert[] = [];
    const scope = scopeOf();
    yield* assortmentDecisionEvidenceStoreFromInsert((row) => {
      rows.push(row);
      return Effect.succeed(Option.some(id));
    }, scope).persist(recorded);
    const connection = testSqlConnection((sql) => {
      expect(sql).not.toMatch(/insert|update|delete/iu);
      if (sql.includes('current_user')) {
        return Effect.succeed([{ legal_entity_id: sellerId, role: 'ontos_runtime', tenant_id: tenantId }]);
      }
      if (sql.includes('assortment_decision_evidence')) {
        return Effect.succeed(
          rows.map(({ decisionJson, legalEntityId, outcome, requestFingerprint, requestJson }) => ({
            decisionEvidenceId: id,
            decisionJson,
            legalEntityId,
            outcome,
            requestFingerprint,
            requestJson,
            tenantId,
          })),
        );
      }
      return Effect.succeed([]);
    });
    const pg = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    );
    const database = yield* Effect.provideContext(makeWithDefaults(), pg);
    yield* at(confirmedAt);
    const failure = yield* database.transaction((raw) =>
      Effect.gen(function* issue() {
        const transaction = yield* installOperationalScope(raw, scope, defineDatabaseIdentityEnrollment([]));
        const { issuer } = yield* getActionServiceFactory(issueAssortmentCommitmentConfirmationAction)(
          transaction,
          scope,
          'composition-1',
        );
        return yield* Effect.flip(issuer.issue(payload, metadata('invocation-closed')));
      }),
    );
    expect(Schema.is(AssortmentCommitmentConfirmationUnavailable)(failure)).toBe(true);
    expect(failure).toMatchObject({
      cause: { code: 'DEPENDENCY_FAILURE', safeReasonCode: 'DEPENDENCY_UNAVAILABLE' },
      reason: 'A Current Assortment PURCHASE proof cannot be established',
    });
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(randomBytes)), withStandInDatabaseClock),
);

it.effect('refuses a known denial apart from an owner that cannot answer, and records nothing', () =>
  Effect.gen(function* denialVersusUnknown() {
    const exact = allow('variant-1');
    const owners = world(guestSubject, { 'variant-1': [allow(), exact] });
    yield* at(decidedAt);
    const payload = payloadFor(evidenceOf(yield* owners.record(atomic('variant-1')), topLevel('variant-1')), exact);
    yield* at(confirmedAt);

    const otherSelection = yield* Effect.exit(
      owners
        .issuer({
          ...owners.ownerEvidence,
          resolveCatalogSelection: () =>
            Effect.succeed(
              Schema.decodeUnknownSync(AssortmentCatalogSelectionResolutionSchema)({
                selection: atomic('variant-2'),
                source: { evidenceRef: catalogRef('catalog.selection-evidence', 'e'), ownerModuleId: 'catalog.owner' },
              }),
            ),
        })
        .issue(payload, metadata('invocation-selection')),
    );
    expect(failureTag(otherSelection)).toBe('AssortmentCommitmentConfirmationUnavailable');

    const otherSubject = yield* Effect.exit(
      owners
        .issuer({ ...owners.ownerEvidence, resolveGuestPurchaseContext: () => Effect.succeed(otherGuest) })
        .issue(payload, metadata('invocation-subject')),
    );
    expect(failureTag(otherSubject)).toBe('AssortmentCommitmentConfirmationUnavailable');

    // A conflicting rule set is not a denial: the Current outcome is unknown.
    owners.state.rules = { 'variant-1': [allow(), exact, deny('variant-1')] };
    const conflict = yield* Effect.exit(owners.issuer().issue(payload, metadata('invocation-conflict')));
    expect(failureTag(conflict)).toBe('AssortmentCommitmentConfirmationUnavailable');

    // An ordinary rule change before issuance is decided now: the exact product is denied.
    owners.state.rules = { 'variant-1': [allow(), deny('variant-1')] };
    const denied = yield* Effect.exit(owners.issuer().issue(payload, metadata('invocation-denied')));
    expect(failureTag(denied)).toBe('AssortmentCommitmentConfirmationInvalid');
    expect(owners.issued).toHaveLength(0);
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(randomBytes)), withStandInDatabaseClock),
);

it.effect('confirms only a Candidate of the recorded decision that is still maximal ALLOW now', () =>
  Effect.gen(function* exactCandidate() {
    const broad = allow();
    const exact = allow('variant-1');
    const owners = world(guestSubject, { 'variant-1': [broad, exact] });
    yield* at(decidedAt);
    const evidence = evidenceOf(yield* owners.record(atomic('variant-1')), topLevel('variant-1'));
    yield* at(confirmedAt);

    const nonMaximal = yield* Effect.exit(
      owners.issuer().issue(payloadFor(evidence, broad), metadata('invocation-broad')),
    );
    expect(failureTag(nonMaximal)).toBe('AssortmentCommitmentConfirmationInvalid');

    // A Candidate the recorded decision never rested on is not substituted in, even when it is maximal now.
    const added = allow('variant-1');
    owners.state.rules = { 'variant-1': [broad, exact, added] };
    const changedSet = yield* Effect.exit(
      owners.issuer().issue(payloadFor(evidence, exact), metadata('invocation-changed-set')),
    );
    expect(failureTag(changedSet)).toBe('AssortmentCommitmentConfirmationInvalid');
    const substituted = yield* Effect.exit(
      owners.issuer().issue(payloadFor(evidence, added), metadata('invocation-added')),
    );
    expect(failureTag(substituted)).toBe('AssortmentCommitmentConfirmationInvalid');
    expect(owners.issued).toHaveLength(0);
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(randomBytes)), withStandInDatabaseClock),
);

it.effect('refuses foreign, unknown or mismatched Decision Evidence before deciding anything', () =>
  Effect.gen(function* foreignEvidence() {
    const exact = allow('variant-1');
    const other = allow('variant-2');
    const owners = world(guestSubject, { 'variant-1': [exact], 'variant-2': [other] });
    yield* at(decidedAt);
    const first = evidenceOf(yield* owners.record(atomic('variant-1')), topLevel('variant-1'));
    const second = evidenceOf(yield* owners.record(atomic('variant-2')), topLevel('variant-2'));
    yield* at(confirmedAt);

    // The evidence of another Selection cannot be lent to this constituent.
    const transplanted = yield* Effect.exit(
      owners.issuer().issue(payloadFor(second, exact, topLevel('variant-1')), metadata('invocation-transplant')),
    );
    expect(failureTag(transplanted)).toBe('AssortmentCommitmentConfirmationScopeMismatch');

    const unknown = yield* Effect.exit(
      owners.issuer().issue(
        payloadFor(
          {
            ...first,
            decisionEvidence: yield* Schema.decodeUnknownEffect(AssortmentConsumerDecisionEvidenceReferenceSchema)({
              ...first.decisionEvidence,
              evidenceRef: {
                ...first.decisionEvidence.evidenceRef,
                resourceId: '99999999-0000-4000-8000-000000000000',
              },
            }),
          },
          exact,
        ),
        metadata('invocation-unknown'),
      ),
    );
    expect(failureTag(unknown)).toBe('AssortmentCommitmentConfirmationUnavailable');

    const revised = yield* Effect.exit(
      owners.issuer().issue(
        payloadFor(
          {
            ...first,
            decisionEvidence: yield* Schema.decodeUnknownEffect(AssortmentConsumerDecisionEvidenceReferenceSchema)({
              ...first.decisionEvidence,
              sourceRevision: {
                ownerModuleId: 'commerce.assortment',
                revision: 'r1',
                sourceRef: ref('commerce.assortment', 'commerce.assortment.decision-evidence', 'other'),
              },
            }),
          },
          exact,
        ),
        metadata('invocation-revision'),
      ),
    );
    expect(failureTag(revised)).toBe('AssortmentCommitmentConfirmationInvalid');

    // Evidence recorded for one legal entity is not answered in another legal entity's execution.
    const foreignScope = yield* Effect.exit(
      owners.evaluation().evaluate(payloadFor(first, exact), scopeOf(otherSellerId), DateTime.makeUnsafe(confirmedAt)),
    );
    expect(failureTag(foreignScope)).toBe('AssortmentCommitmentConfirmationScopeMismatch');
    expect(owners.issued).toHaveLength(0);
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(randomBytes)), withStandInDatabaseClock),
);

it.effect('confirms a Set and each required component only with its own evidence and pinned composition', () =>
  Effect.gen(function* setConstituents() {
    const setAllow = allow('set-variant');
    const aAllow = allow('component-a');
    const bAllow = allow('component-b');
    const owners = world(guestSubject, {
      'component-a': [aAllow],
      'component-b': [bAllow],
      'set-variant': [setAllow],
    });
    yield* at(decidedAt);
    const recorded = yield* owners.record(setSelection, setComposition());
    expect(recorded.consumerEvidence?.composedOutcome).toBe('ELIGIBLE');
    const root = evidenceOf(recorded, { catalogSelection: setSelection, role: 'TOP_LEVEL' });
    const a = evidenceOf(recorded, component('component-a'));
    const b = evidenceOf(recorded, component('component-b'));
    yield* at(confirmedAt);

    const rootProof = yield* owners.issuer().issue(payloadFor(root, setAllow), metadata('invocation-root'));
    const aProof = yield* owners.issuer().issue(payloadFor(a, aAllow), metadata('invocation-a'));
    const bProof = yield* owners.issuer().issue(payloadFor(b, bAllow), metadata('invocation-b'));
    expect([rootProof, aProof, bProof].map(({ constituent }) => constituent.role)).toEqual([
      'TOP_LEVEL',
      'REQUIRED_COMPONENT',
      'REQUIRED_COMPONENT',
    ]);

    // The first component's proof does not cover the second; its evidence cannot be lent to the second either.
    const covers = yield* Effect.exit(
      validateAssortmentCommitmentConfirmation(aProof, payloadFor(b, bAllow), aProof.issuedAt),
    );
    expect(failureTag(covers)).toBe('AssortmentCommitmentConfirmationScopeMismatch');
    const lent = yield* Effect.exit(
      owners.issuer().issue(payloadFor(a, bAllow, component('component-b')), metadata('invocation-lent')),
    );
    expect(failureTag(lent)).toBe('AssortmentCommitmentConfirmationScopeMismatch');

    // The Set is decided again from its pinned composition: another revision now is not the Bundle's Set.
    owners.state.compositionRevision = 'composition-r2';
    const repinned = yield* Effect.exit(
      owners.issuer().issue(payloadFor(root, setAllow), metadata('invocation-repinned')),
    );
    expect(failureTag(repinned)).toBe('AssortmentCommitmentConfirmationUnavailable');
    expect(owners.issued).toHaveLength(3);
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(randomBytes)), withStandInDatabaseClock),
);

it.effect('blocks a Set whose required component is denied, for the Set and for that component', () =>
  Effect.gen(function* deniedComponent() {
    const setAllow = allow('set-variant');
    const owners = world(guestSubject, {
      'component-a': [allow('component-a')],
      'component-b': [allow('component-b')],
      'set-variant': [setAllow],
    });
    yield* at(decidedAt);
    const recorded = yield* owners.record(setSelection, setComposition());
    const root = evidenceOf(recorded, { catalogSelection: setSelection, role: 'TOP_LEVEL' });
    yield* at(confirmedAt);

    owners.state.rules = { ...owners.state.rules, 'component-b': [deny('component-b')] };
    const setDenied = yield* Effect.exit(
      owners.issuer().issue(payloadFor(root, setAllow), metadata('invocation-set-denied')),
    );
    expect(failureTag(setDenied)).toBe('AssortmentCommitmentConfirmationInvalid');

    yield* at(decidedAt);
    const deniedRecord = yield* owners.record(setSelection, setComposition());
    expect(deniedRecord.consumerEvidence?.composedOutcome).toBe('INELIGIBLE');
    const deniedB = evidenceOf(deniedRecord, component('component-b'));
    yield* at(confirmedAt);
    const componentDenied = yield* Effect.exit(
      owners.issuer().issue(payloadFor(deniedB, allow('component-b')), metadata('invocation-b-denied')),
    );
    expect(failureTag(componentDenied)).toBe('AssortmentCommitmentConfirmationInvalid');
    expect(owners.issued).toHaveLength(0);
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(randomBytes)), withStandInDatabaseClock),
);

it.effect('keeps an issued proof through a later rule change until expiry; renewal is a new owner decision', () =>
  Effect.gen(function* boundedGuarantee() {
    const exact = allow('variant-1');
    const owners = world(guestSubject, { 'variant-1': [exact] });
    yield* at(decidedAt);
    const payload = payloadFor(evidenceOf(yield* owners.record(atomic('variant-1')), topLevel('variant-1')), exact);
    yield* at(confirmedAt);
    const first = yield* owners.issuer().issue(payload, metadata('invocation-first'));

    // Renewal before expiry is a new immutable instance; the first is unchanged and still usable.
    yield* at('2026-09-22T10:02:20.000Z');
    const renewed = yield* owners.issuer().issue(payload, metadata('invocation-renewed'));
    expect(renewed.confirmationRef.resourceId).not.toBe(first.confirmationRef.resourceId);
    expect(DateTime.formatIso(renewed.issuedAt)).toBe('2026-09-22T10:02:20.000Z');

    // A later ordinary rule change does not revoke the unexpired proof, but no new proof can be issued.
    owners.state.rules = { 'variant-1': [allow(), deny('variant-1')] };
    const used = yield* owners.verifier.verify(first, payload, DateTime.makeUnsafe('2026-09-22T10:02:29.999Z'));
    expect(used).toEqual(first);
    const refused = yield* Effect.exit(owners.issuer().issue(payload, metadata('invocation-after-change')));
    expect(failureTag(refused)).toBe('AssortmentCommitmentConfirmationInvalid');

    // At its expiry the proof is unusable; it is not extended in place.
    const expired = yield* Effect.exit(owners.verifier.verify(first, payload, first.expiresAt));
    expect(failureTag(expired)).toBe('AssortmentCommitmentConfirmationExpired');
    expect(owners.issued).toHaveLength(2);
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(randomBytes)), withStandInDatabaseClock),
);

it.effect('verifies only a Confirmation the issuer recorded, unchanged, in its own scope', () =>
  Effect.gen(function* issuerVerification() {
    const exact = allow('variant-1');
    const owners = world(guestSubject, { 'variant-1': [exact] });
    yield* at(decidedAt);
    const payload = payloadFor(evidenceOf(yield* owners.record(atomic('variant-1')), topLevel('variant-1')), exact);
    yield* at(confirmedAt);
    const issued = yield* owners.issuer().issue(payload, metadata('invocation-verify'));
    const use = DateTime.makeUnsafe('2026-09-22T10:02:10.000Z');

    expect((yield* owners.verifier.verify(issued, payload, use)).confirmationRef).toEqual(issued.confirmationRef);

    const forged = {
      ...issued,
      confirmationRef: ref(
        'commerce.assortment',
        'commerce.assortment.commitment-confirmation',
        '99999999-0000-4000-8000-000000000001',
      ),
    };
    expect(failureTag(yield* Effect.exit(owners.verifier.verify(forged, payload, use)))).toBe(
      'AssortmentCommitmentConfirmationInvalid',
    );
    const extended = { ...issued, expiresAt: DateTime.makeUnsafe('2026-09-22T10:02:31.000Z') };
    expect(failureTag(yield* Effect.exit(owners.verifier.verify(extended, payload, use)))).toBe(
      'AssortmentCommitmentConfirmationInvalid',
    );
    const otherTenant = {
      ...issued,
      confirmationRef: ref(
        'commerce.assortment',
        'commerce.assortment.commitment-confirmation',
        issued.confirmationRef.resourceId,
        '018f8b4e-35a2-7b51-8d56-91a4f37d6a12',
      ),
    };
    expect(failureTag(yield* Effect.exit(owners.verifier.verify(otherTenant, payload, use)))).toBe(
      'AssortmentCommitmentConfirmationInvalid',
    );
    const otherAttempt = { ...payload, attemptRef: ref('commerce.order', 'commerce.order.commitment-attempt', 'a-2') };
    expect(failureTag(yield* Effect.exit(owners.verifier.verify(issued, otherAttempt, use)))).toBe(
      'AssortmentCommitmentConfirmationScopeMismatch',
    );
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, SecureRandom.make(randomBytes)), withStandInDatabaseClock),
);
