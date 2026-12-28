import { createHash, randomUUID } from 'node:crypto';

import {
  ASSORTMENT_REQUEST_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  defineDatabaseIdentityEnrollment,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { count, sql } from 'drizzle-orm';
import { Context, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import {
  AssortmentCatalogSelectionSchema,
  AssortmentDecisionSubjectSchema,
  AssortmentTrustedCommerceContextSchema,
} from '../../shared/domain/decision-contracts.ts';
import {
  AssortmentPurchaseEvaluationRequestSchema,
  makeAssortmentDecisionEvaluation,
} from '../../shared/domain/ports/decision-evaluation.ts';
import {
  AssortmentCatalogSelectionResolutionSchema,
  AssortmentCommerceMembershipPredicate,
  AssortmentOwnerEvidence,
  AssortmentSetCompositionResolutionSchema,
  makeUnavailableAssortmentOwnerEvidencePort,
} from '../../shared/domain/ports/owner-evidence.ts';
import type { AssortmentOwnerEvidencePort } from '../../shared/domain/ports/owner-evidence.ts';
import { adaptCommerceCustomerGroupMemberships } from '../../src/adapters/commerce-customer-group-memberships.ts';
import {
  assortmentDecisionEvaluationForScope,
  assortmentGuestPurchaseEvidenceStoreForScope,
  assortmentPurchaseEvidenceAnswerForScope,
} from '../../src/services/decision-evidence.repository.ts';
import { readAssortmentDecisionSetV1 } from '../../src/services/decision-set-reader.ts';
import {
  assortmentPolicyPersistenceForScope,
  ruleRevisionRef,
} from '../../src/services/policy-administration.service.ts';
import {
  AssortmentPurchaseDecisionSets,
  makeAssortmentPurchaseDecisionSource,
} from '../../src/services/purchase-decision-source.ts';
import { getReadHandler, getReadServiceFactory } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { purchaseRead } from '../../src/api/purchase.read.ts';
import { decisionEvidence } from '../../src/database/schema.ts';
import { guestVisibilityFixture, identityConnectionString } from '../support/guest-visibility-fixture.ts';
import type { GuestVisibilityDatabases, GuestVisibilityFixture } from '../support/guest-visibility-fixture.ts';

const operationTime = '2030-02-01T00:00:00.000Z';
const bindingStart = '2030-01-01T00:00:00.000Z';

/** The administrative login (policy writes, raw reads) and the Assortment request login with its gateway grant. */
const connections = Effect.gen(function* proofDatabases() {
  const identities = yield* loadDatabaseIdentityConnections({
    enrollment: defineDatabaseIdentityEnrollment([]),
    envPath: '/dev/null',
  });
  const adminClient = yield* makeTestPgClient(identities.admin.connectionString);
  const issuer = yield* makeTestPgClient(yield* identityConnectionString(identities, SHELL_GATEWAY_ISSUER_IDENTITY));
  const request = yield* makeTestPgClient(yield* identityConnectionString(identities, ASSORTMENT_REQUEST_IDENTITY));
  const [admin, runtime] = yield* Effect.all(
    [makeTestDatabaseFromClient(adminClient, coreRelations), makeTestDatabaseFromClient(request, coreRelations)],
    { concurrency: 1 },
  );
  const sealed: GuestVisibilityDatabases = { admin, gateway: { admin: adminClient, issuer }, runtime };
  return sealed;
});

const subjectOf = (value: typeof AssortmentDecisionSubjectSchema.Encoded) =>
  Schema.decodeUnknownSync(Schema.toType(AssortmentDecisionSubjectSchema))(value);

const world = (databases: GuestVisibilityDatabases, identities?: { legalEntityId?: string; tenantId?: string }) => {
  const fixture = guestVisibilityFixture(databases, identities);
  const { legalEntityId, scope, tenantId } = fixture;
  const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
    moduleId,
    resourceId,
    resourceType,
    tenantId,
  });
  const channelRef = ref('commerce.channel', 'commerce.channel.channel', 'B2C');
  const sellingLegalEntityRef = ref('core.identity', 'core.identity.legal-entity', legalEntityId);
  const productRef = ref('commerce.catalog', 'commerce.catalog.product', randomUUID());
  const variant = () => ref('commerce.catalog', 'commerce.catalog.variant', randomUUID());
  const compositionRevision = {
    ownerModuleId: 'commerce.catalog' as const,
    revision: 'composition-r1',
    sourceRef: ref('commerce.catalog', 'commerce.catalog.set-composition-revision', 'composition-r1'),
  };
  const selectionOf = (variantRef: ReturnType<typeof variant>) =>
    Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
      configuration: { kind: 'NONE' },
      productRef,
      variantKind: 'ATOMIC',
      variantRef,
    });
  const setSelectionOf = (variantRef: ReturnType<typeof variant>) =>
    Schema.decodeUnknownSync(AssortmentCatalogSelectionSchema)({
      configuration: { kind: 'NONE' },
      productRef,
      setCompositionRevision: compositionRevision,
      variantKind: 'SET',
      variantRef,
    });
  const trusted = Schema.decodeUnknownSync(AssortmentTrustedCommerceContextSchema)({
    channelRef,
    operationTime,
    sellingLegalEntityRef,
    tenantId,
  });
  const profileRef = ref(
    'commerce.customer-context',
    'commerce.customer-context.retail-customer-profile',
    randomUUID(),
  );
  const groupRef = ref('commerce.customer-context', 'commerce.customer-context.customer-group', randomUUID());
  const retail = subjectOf({ kind: 'IDENTIFIED', subject: { kind: 'RETAIL_CUSTOMER_PROFILE', profileRef } });
  const guest = subjectOf({
    guestEvidence: {
      evidenceRef: ref('commerce.assortment', 'commerce.assortment.guest-browse-context', randomUUID()),
      ownerModuleId: 'commerce.assortment',
    },
    kind: 'GUEST_PURCHASE_CONTEXT',
  });

  /** Policy writes always go through the owner's persistence as the administrative login. */
  const asAdmin = <Value, Failure>(
    operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure>,
  ) =>
    databases.admin.transaction((transaction) =>
      installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(operation)),
    );
  const bind = Effect.fn('PurchaseProof.bind')(function* bind(input: {
    readonly audience?:
      | { readonly groupRef: typeof groupRef; readonly kind: 'COMMERCE_CUSTOMER_GROUP' }
      | { readonly kind: 'SHARED' };
    readonly effect: 'ALLOW' | 'DENY';
    readonly selector:
      | { readonly kind: 'ALL' }
      | { readonly kind: 'VARIANT'; readonly variantRef: ReturnType<typeof variant> };
  }) {
    const rule = Schema.decodeUnknownSync(CreateRulePayloadSchema)({
      effect: input.effect,
      provenanceRef: 'purchase-proofs:rule',
      purpose: 'PURCHASE',
      reason: 'Purchase proof fixture',
      selector: input.selector,
      stableCode: `purchase-proofs.${randomUUID()}`,
    });
    const created = yield* asAdmin((transaction) =>
      assortmentPolicyPersistenceForScope(transaction, scope).createRule({
        ...rule,
        actionInvocationId: randomUUID(),
        actorPrincipalId: scope.principalId,
        tenantId,
      }),
    );
    if (!('initialRuleRevisionId' in created)) {
      return yield* Effect.die(new Error('Expected a new Rule'));
    }
    const binding = Schema.decodeUnknownSync(CreateApplicabilityBindingPayloadSchema)({
      audience: input.audience ?? { kind: 'SHARED' },
      commercialScope: { channelRef, sellingLegalEntityRef },
      effectiveFrom: bindingStart,
      provenanceRef: 'purchase-proofs:binding',
      reason: 'Purchase proof fixture',
      ruleRevisionRef: ruleRevisionRef(tenantId, created.initialRuleRevisionId, 1),
    });
    return yield* asAdmin((transaction) =>
      assortmentPolicyPersistenceForScope(transaction, scope).createBinding({
        ...binding,
        actionInvocationId: randomUUID(),
        actorPrincipalId: scope.principalId,
        legalEntityId,
        tenantId,
      }),
    );
  });

  /** Customer Context as a mutable owner: the customer's groups can change between two decisions. */
  const groups: (typeof groupRef)[] = [];
  const memberships = { groups };
  const membershipRefs = new Map<string, ReturnType<typeof ref>>();
  const digestOf = () =>
    createHash('sha256')
      .update(
        memberships.groups
          .map((group) => group.resourceId)
          .toSorted()
          .join(','),
      )
      .digest('hex');
  const profile = { profileKind: 'RETAIL' as const, profileRef };
  const customerContext = adaptCommerceCustomerGroupMemberships({
    observe: () =>
      Effect.succeed({
        asOf: operationTime,
        legalEntityId,
        memberships: memberships.groups.map((group) => {
          const membershipRef =
            membershipRefs.get(group.resourceId) ??
            ref('commerce.customer-context', 'commerce.customer-context.customer-group-membership', randomUUID());
          membershipRefs.set(group.resourceId, membershipRef);
          return {
            assignedAt: '2030-01-01T00:00:00.000Z',
            assignmentReason: 'fixture',
            effectiveFrom: '2030-01-01T00:00:00.000Z',
            effectiveTo: null,
            groupRef: group,
            membershipRef,
            profile,
            removal: null,
            revision: 1,
            state: 'VALID' as const,
          };
        }),
        predicateRef: AssortmentCommerceMembershipPredicate,
        profile,
        proof: {
          complete: true,
          digestAlgorithm: 'SHA-256',
          itemCount: memberships.groups.length,
          membershipSetSha256: digestOf(),
        },
      }),
    requestCorrelation: 'purchase-proofs',
    trustedLegalEntityId: legalEntityId,
    trustedTenantId: tenantId,
    verify: (request) =>
      Effect.succeed({
        asOf: request.asOf,
        itemCount: memberships.groups.length,
        legalEntityId,
        membershipSetSha256: digestOf(),
        predicateRef: AssortmentCommerceMembershipPredicate,
        profile,
        status:
          request.membershipSetSha256 === digestOf() && request.proofItemCount === memberships.groups.length
            ? ('CURRENT' as const)
            : ('STALE' as const),
      }),
  });

  const composition = (setVariant: ReturnType<typeof variant>, components: readonly ReturnType<typeof variant>[]) =>
    Schema.decodeUnknownSync(AssortmentSetCompositionResolutionSchema)({
      composition: {
        requiredComponents: components.map((component) => ({
          catalogSelection: selectionOf(component),
          role: 'REQUIRED_COMPONENT',
        })),
        setCompositionRevision: compositionRevision,
      },
      source: {
        evidenceRef: ref(
          'commerce.catalog',
          'commerce.catalog.set-composition-evidence',
          `evidence-${setVariant.resourceId}`,
        ),
        ownerModuleId: 'commerce.catalog',
        sourceRevision: compositionRevision,
      },
    });

  const owners = (
    subject: typeof retail,
    options: { readonly composition?: ReturnType<typeof composition> } = {},
  ): AssortmentOwnerEvidencePort => ({
    ...makeUnavailableAssortmentOwnerEvidencePort(),
    ...customerContext,
    resolveCatalogSelection: ({ selection }) =>
      Effect.succeed(
        Schema.decodeUnknownSync(AssortmentCatalogSelectionResolutionSchema)({
          selection,
          source: {
            evidenceRef: ref('commerce.catalog', 'commerce.catalog.selection-evidence', 'selection-evidence'),
            ownerModuleId: 'commerce.catalog',
          },
        }),
      ),
    resolveGuestPurchaseContext: () =>
      subject.kind === 'GUEST_PURCHASE_CONTEXT' ? Effect.succeed(subject) : Effect.die(new Error('not a Guest')),
    resolveSetComposition: () =>
      options.composition === undefined
        ? Effect.die(new Error('no Set in this world'))
        : Effect.succeed(options.composition),
    resolveSubject: () => Effect.succeed(subject),
    resolveTrustedCommerceContext: () => Effect.succeed(trusted),
  });

  const requestFor = (
    subject: typeof retail,
    selection: ReturnType<typeof selectionOf>,
    setComposition?: ReturnType<typeof composition>['composition'],
  ) =>
    Schema.decodeUnknownSync(AssortmentPurchaseEvaluationRequestSchema)(
      setComposition === undefined
        ? {
            constituent: { catalogSelection: selection, role: 'TOP_LEVEL' },
            decisionPurpose: 'PURCHASE',
            subject,
            trustedContextRef: ref('commerce.gateway', 'commerce.gateway.trusted-context', 'context-1'),
          }
        : {
            constituent: { catalogSelection: selection, role: 'TOP_LEVEL' },
            decisionPurpose: 'PURCHASE',
            setComposition,
            subject,
            trustedContextRef: ref('commerce.gateway', 'commerce.gateway.trusted-context', 'context-1'),
          },
    );
  const read = { correlationId: scope.correlationId, legalEntityId, principalId: scope.principalId, tenantId };

  const evidenceRows = () =>
    databases.admin
      .execute<{ readonly id: string; readonly outcome: string; readonly role: string; readonly variant: string }>(
        sql`select decision_evidence_id::text as id, outcome,
              request_json -> 'constituent' ->> 'role' as role,
              request_json -> 'constituent' -> 'catalogSelection' -> 'variantRef' ->> 'resourceId' as variant
            from assortment.assortment_decision_evidence
            where tenant_id = ${tenantId}::uuid order by recorded_at, decision_evidence_id`,
        'objects',
      )
      .pipe(Effect.orDie);

  return {
    asAdmin,
    bind,
    composition,
    evidenceRows,
    fixture,
    groupRef,
    guest,
    memberships,
    owners,
    read,
    requestFor,
    retail,
    scope,
    selectionOf,
    setSelectionOf,
    tenantId,
    variant,
  };
};
type World = ReturnType<typeof world>;

/** Assortment's own decision sets as the owner reads them in the transaction at hand. */
const decisionSets = (transaction: ScopedTransactionExecutor) =>
  AssortmentPurchaseDecisionSets.of({
    boundaries: (query) =>
      readAssortmentDecisionSetV1(transaction, query).pipe(
        Effect.flatMap((set) =>
          set.kind === 'COMPLETE_BOUNDARY_SET' ? Effect.succeed(set) : Effect.die(new Error('unexpected set')),
        ),
        Effect.orDie,
      ),
    candidates: (query) =>
      readAssortmentDecisionSetV1(transaction, query).pipe(
        Effect.flatMap((set) =>
          set.kind === 'COMPLETE_ORDINARY_CANDIDATE_SET'
            ? Effect.succeed(set)
            : Effect.die(new Error('unexpected set')),
        ),
        Effect.orDie,
      ),
  });

const asRuntime = <Value, Failure>(
  fixture: GuestVisibilityFixture,
  operation: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure>,
) => fixture.asRuntime(operation);

const outcomeOf = (result: { readonly decision: { readonly outcome: string } }) => result.decision.outcome;

it.live('(a) decides an anonymous Guest PURCHASE and appends its evidence through the owner routine', () =>
  Effect.scoped(
    Effect.gen(function* guestPath() {
      const databases = yield* connections;
      const w = world(databases);
      const bought = w.variant();
      yield* w.bind({ effect: 'ALLOW', selector: { kind: 'VARIANT', variantRef: bought } });
      const owners = w.owners(w.guest);

      // As the Assortment request login (no table privilege on the ledger): the guest routine is the only writer.
      const guestEvaluation = (transaction: ScopedTransactionExecutor) =>
        makeAssortmentDecisionEvaluation({
          evidenceStore: assortmentGuestPurchaseEvidenceStoreForScope(transaction, w.fixture.scope),
          source: makeAssortmentPurchaseDecisionSource(
            Context.make(AssortmentOwnerEvidence, owners).pipe(
              Context.add(AssortmentPurchaseDecisionSets, decisionSets(transaction)),
            ),
          ),
        });
      const decide = () =>
        asRuntime(w.fixture, (transaction) =>
          guestEvaluation(transaction).evaluatePurchase(w.requestFor(w.guest, w.selectionOf(bought)), w.read),
        );
      const first = yield* decide();
      expect(first.decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
      const [item] = first.consumerEvidence?.evaluatedConstituents ?? [];
      if (item === undefined || item.outcome !== 'ELIGIBLE') {
        throw new Error('Expected stored ELIGIBLE Guest evidence');
      }
      const rows = yield* w.evidenceRows();
      expect(rows).toEqual([
        {
          id: item.decisionEvidence.evidenceRef.resourceId,
          outcome: 'ELIGIBLE',
          role: 'TOP_LEVEL',
          variant: bought.resourceId,
        },
      ]);
      // Equal facts are one record: deciding again answers the existing one.
      const again = yield* decide();
      expect(again.consumerEvidence?.evaluatedConstituents[0]).toMatchObject({
        decisionEvidence: { evidenceRef: { resourceId: rows[0]?.id } },
      });
      expect(yield* w.evidenceRows()).toHaveLength(1);

      // The Guest's evidence verifies CURRENT as the request login reads it back.
      const answer = yield* asRuntime(w.fixture, (transaction) =>
        assortmentPurchaseEvidenceAnswerForScope(transaction, w.fixture.scope, owners)(rows[0]?.id ?? ''),
      );
      expect(answer).toMatchObject({ currentness: 'CURRENT', outcome: 'ELIGIBLE', subject: { kind: 'GUEST' } });

      // The routine takes anonymous PURCHASE evidence only: a Retail decision through it is refused, nothing stored.
      yield* w.bind({ effect: 'ALLOW', selector: { kind: 'ALL' } });
      const retailThroughGuestRoutine = yield* asRuntime(w.fixture, (transaction) =>
        makeAssortmentDecisionEvaluation({
          evidenceStore: assortmentGuestPurchaseEvidenceStoreForScope(transaction, w.fixture.scope),
          source: makeAssortmentPurchaseDecisionSource(
            Context.make(AssortmentOwnerEvidence, w.owners(w.retail)).pipe(
              Context.add(AssortmentPurchaseDecisionSets, decisionSets(transaction)),
            ),
          ),
        }).evaluatePurchase(w.requestFor(w.retail, w.selectionOf(bought)), w.read),
      ).pipe(Effect.result);
      // Either the transaction fails or the evaluation answers INDETERMINATE; never a stored Retail record.
      expect((yield* w.evidenceRows()).filter((row) => row.id !== rows[0]?.id)).toEqual([]);
      expect(
        Result.isSuccess(retailThroughGuestRoutine) ? outcomeOf(retailThroughGuestRoutine.success) : 'FAILED',
      ).not.toBe('ELIGIBLE');
    }),
  ),
);

/** The evaluation as the request login composes it, with real owners: the same composition `purchaseRead` builds. */
const evaluateAsRuntime = (w: World, owners: AssortmentOwnerEvidencePort, request: ReturnType<World['requestFor']>) =>
  asRuntime(w.fixture, (transaction) =>
    assortmentDecisionEvaluationForScope(transaction, w.fixture.scope, owners).evaluatePurchase(request, w.read),
  );

const answerAsRuntime = (w: World, owners: AssortmentOwnerEvidencePort, evidenceId: string) =>
  asRuntime(w.fixture, (transaction) =>
    assortmentPurchaseEvidenceAnswerForScope(transaction, w.fixture.scope, owners)(evidenceId),
  );

it.live('(b) stores a Set root and every component as evidence that satisfies the ledger constraints', () =>
  Effect.scoped(
    Effect.gen(function* setEvidence() {
      const databases = yield* connections;
      const w = world(databases);
      const [setVariant, componentA, componentB] = [w.variant(), w.variant(), w.variant()];
      // One shared ALLOW for everything of this Seller.
      yield* w.bind({ effect: 'ALLOW', selector: { kind: 'ALL' } });
      const composition = w.composition(setVariant, [componentA, componentB]);
      const owners = w.owners(w.retail, { composition });
      const request = w.requestFor(w.retail, w.setSelectionOf(setVariant), composition.composition);

      const result = yield* evaluateAsRuntime(w, owners, request);
      expect(result.decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
      const constituents = result.consumerEvidence?.evaluatedConstituents ?? [];
      expect(constituents).toHaveLength(3);
      const rows = yield* w.evidenceRows();
      // The Set root and both required components are three records of one decision, every one ELIGIBLE.
      expect(rows.map((row) => row.outcome)).toEqual(['ELIGIBLE', 'ELIGIBLE', 'ELIGIBLE']);
      expect(rows.map((row) => row.role).toSorted()).toEqual(['REQUIRED_COMPONENT', 'REQUIRED_COMPONENT', 'TOP_LEVEL']);
      expect(new Set(rows.map((row) => row.variant))).toEqual(
        new Set([setVariant.resourceId, componentA.resourceId, componentB.resourceId]),
      );
      // Every one of them verifies as CURRENT from the stored row, root and components alike.
      for (const row of rows) {
        expect(yield* answerAsRuntime(w, owners, row.id)).toMatchObject({
          currentness: 'CURRENT',
          outcome: 'ELIGIBLE',
        });
      }

      // A component that is denied: the Set is INELIGIBLE, and only evaluated constituents are recorded.
      const denied = w.variant();
      yield* w.bind({ effect: 'DENY', selector: { kind: 'VARIANT', variantRef: denied } });
      const deniedComposition = w.composition(setVariant, [componentA, denied]);
      const refusedSet = yield* evaluateAsRuntime(
        w,
        w.owners(w.retail, { composition: deniedComposition }),
        w.requestFor(w.retail, w.setSelectionOf(setVariant), deniedComposition.composition),
      );
      expect(refusedSet.decision).toMatchObject({ outcome: 'INELIGIBLE' });
      expect((yield* w.evidenceRows()).some((row) => row.outcome === 'INELIGIBLE')).toBe(true);
    }),
  ),
);

it.live('(c) keeps a group membership proof when a group DENY did not match, and a changed membership is STALE', () =>
  Effect.scoped(
    Effect.gen(function* groupMembership() {
      const databases = yield* connections;
      const w = world(databases);
      const bought = w.variant();
      const variantSelector = { kind: 'VARIANT', variantRef: bought } as const;
      yield* w.bind({ effect: 'ALLOW', selector: variantSelector });
      yield* w.bind({
        audience: { groupRef: w.groupRef, kind: 'COMMERCE_CUSTOMER_GROUP' },
        effect: 'DENY',
        selector: variantSelector,
      });
      const owners = w.owners(w.retail);
      const request = w.requestFor(w.retail, w.selectionOf(bought));

      // The customer is not in G: the group DENY does not match, the SHARED ALLOW decides.
      const eligible = yield* evaluateAsRuntime(w, owners, request);
      expect(eligible.decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
      const [first] = eligible.consumerEvidence?.evaluatedConstituents ?? [];
      if (first === undefined || first.outcome !== 'ELIGIBLE') {
        throw new Error('Expected stored ELIGIBLE evidence');
      }
      const evidenceId = first.decisionEvidence.evidenceRef.resourceId;
      // The stored evidence carries the membership proof (the DENY did not match, yet it was possible).
      const proofRows = yield* databases.admin
        .execute<{ readonly proofs: number }>(
          sql`select count(*)::int as proofs
              from assortment.assortment_decision_evidence,
                jsonb_array_elements(decision_json -> 'evidence' -> 'setCompleteness') as proof
              where decision_evidence_id = ${evidenceId}::uuid
                and proof ->> 'predicate' = ${AssortmentCommerceMembershipPredicate}`,
          'objects',
        )
        .pipe(Effect.orDie);
      expect(proofRows[0]?.proofs).toBe(1);
      expect(yield* answerAsRuntime(w, owners, evidenceId)).toMatchObject({
        currentness: 'CURRENT',
        outcome: 'ELIGIBLE',
        subject: { kind: 'RETAIL_PROFILE' },
      });

      // The customer joins G: the verification of the earlier evidence is STALE ...
      w.memberships.groups.push(w.groupRef);
      expect(yield* answerAsRuntime(w, owners, evidenceId)).toMatchObject({
        currentness: 'STALE',
        outcome: 'ELIGIBLE',
      });
      // ... and a fresh decision is INELIGIBLE through the group's DENY.
      const fresh = yield* evaluateAsRuntime(w, owners, request);
      expect(fresh.decision).toMatchObject({ outcome: 'INELIGIBLE' });
      const [now] = fresh.consumerEvidence?.evaluatedConstituents ?? [];
      if (now === undefined || now.outcome !== 'INELIGIBLE') {
        throw new Error('Expected stored INELIGIBLE evidence');
      }
      expect(yield* answerAsRuntime(w, owners, now.decisionEvidence.evidenceRef.resourceId)).toMatchObject({
        currentness: 'CURRENT',
        outcome: 'INELIGIBLE',
      });
    }),
  ),
);

it.live('(d) never reads, verifies or decides across legal entities of one tenant', () =>
  Effect.scoped(
    Effect.gen(function* legalEntityIsolation() {
      const databases = yield* connections;
      const tenantId = randomUUID();
      const sellerA = world(databases, { tenantId });
      const sellerB = world(databases, { legalEntityId: randomUUID(), tenantId });
      const bought = sellerA.variant();
      // Seller A allows the Variant; Seller B has no rule for it at all.
      yield* sellerA.bind({ effect: 'ALLOW', selector: { kind: 'VARIANT', variantRef: bought } });
      const ownersA = sellerA.owners(sellerA.retail);
      const decided = yield* evaluateAsRuntime(
        sellerA,
        ownersA,
        sellerA.requestFor(sellerA.retail, sellerA.selectionOf(bought)),
      );
      expect(decided.decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
      const [item] = decided.consumerEvidence?.evaluatedConstituents ?? [];
      if (item === undefined || item.outcome !== 'ELIGIBLE') {
        throw new Error('Expected stored ELIGIBLE evidence');
      }
      const evidenceId = item.decisionEvidence.evidenceRef.resourceId;

      // The same tenant, another Seller (own legal entity scope): the record is invisible, not merely stale.
      const crossRead = yield* Effect.result(answerAsRuntime(sellerB, sellerB.owners(sellerB.retail), evidenceId));
      expect(Result.isFailure(crossRead)).toBe(true);
      const asAdminOfB = yield* Effect.result(
        sellerB.asAdmin((transaction) =>
          assortmentPurchaseEvidenceAnswerForScope(
            transaction,
            sellerB.scope,
            sellerB.owners(sellerB.retail),
          )(evidenceId),
        ),
      );
      expect(Result.isFailure(asAdminOfB)).toBe(true);
      // The raw ledger under B's scope shows no row of A either (row-level security, not only a repository filter).
      const visible = yield* asRuntime(sellerB.fixture, (transaction) =>
        transaction.select({ n: count() }).from(decisionEvidence).pipe(Effect.orDie),
      );
      expect(visible).toEqual([{ n: 0 }]);

      // Seller B's own decision of the same Variant rests on B's rules, which say nothing: not ELIGIBLE.
      const other = yield* evaluateAsRuntime(
        sellerB,
        sellerB.owners(sellerB.retail),
        sellerB.requestFor(sellerB.retail, sellerB.selectionOf(bought)),
      );
      expect(other.decision.outcome).not.toBe('ELIGIBLE');
      // A trusted context naming another Seller than the caller's scope is refused.
      const mismatched = yield* Effect.result(
        evaluateAsRuntime(
          sellerB,
          sellerA.owners(sellerA.retail),
          sellerB.requestFor(sellerB.retail, sellerB.selectionOf(bought)),
        ),
      );
      expect(Result.isSuccess(mismatched) ? outcomeOf(mismatched.success) : 'FAILED').not.toBe('ELIGIBLE');
    }),
  ),
);

it.live('(e) records evidence inside the registered purchase read, and stays fail-closed with the shipped owners', () =>
  Effect.scoped(
    Effect.gen(function* readEntrypoint() {
      const databases = yield* connections;
      const w = world(databases);
      const bought = w.variant();
      yield* w.bind({ effect: 'ALLOW', selector: { kind: 'VARIANT', variantRef: bought } });
      const request = w.requestFor(w.retail, w.selectionOf(bought));
      const handler = getReadHandler(purchaseRead);
      const context = <Services>(services: Services) => ({
        readKey: 'commerce.assortment.api.purchase',
        scope: w.fixture.scope,
        services,
      });

      // The registered read exactly as shipped: its service factory wires no owner evidence, so nothing is decided.
      const shipped = yield* asRuntime(w.fixture, (transaction) =>
        getReadServiceFactory(purchaseRead)(transaction, w.fixture.scope, 'a'.repeat(64)).pipe(
          Effect.flatMap((services) => handler(request, context(services))),
        ),
      );
      expect(shipped.result.decision).toMatchObject({ outcome: 'INDETERMINATE' });
      expect(shipped.result.consumerEvidence).toBeUndefined();
      expect(yield* w.evidenceRows()).toEqual([]);

      // The same registered handler over the factory's own composition, with the owners' evidence supplied: the
      // evidence is appended inside the read's transaction as the request login, and read back by the owner.
      const decided = yield* asRuntime(w.fixture, (transaction) =>
        handler(
          request,
          context({
            evaluation: assortmentDecisionEvaluationForScope(transaction, w.fixture.scope, w.owners(w.retail)),
          }),
        ),
      );
      expect(decided.result.decision).toEqual({ outcome: 'ELIGIBLE', retryable: false });
      expect(decided.evidence).toEqual({ resultCount: 1 });
      const [row] = yield* w.evidenceRows();
      expect(row).toMatchObject({ outcome: 'ELIGIBLE', role: 'TOP_LEVEL', variant: bought.resourceId });
      expect(yield* answerAsRuntime(w, w.owners(w.retail), row?.id ?? '')).toMatchObject({ currentness: 'CURRENT' });
    }),
  ),
);
