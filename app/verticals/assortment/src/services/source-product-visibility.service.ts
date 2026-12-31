import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { and, asc, eq, inArray, isNull, like } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';

import { sourceProductVisibilityScopeKey } from '../../shared/domain/source-product-visibility.ts';
import type {
  SetSourceProductVisibilityPayload,
  SourceProductVisibilityScope,
} from '../../shared/domain/source-product-visibility.ts';
import { ASSORTMENT_CANONICAL_REFERENCES } from '../../shared/domain/canonical-references.ts';
import { CatalogProductRefSchema } from '../../shared/domain/decision-contracts.ts';
import type { AssortmentEffectSchema } from '../../shared/domain/decision-contracts.ts';
import { AssortmentPolicyPersistenceUnavailable } from '../../shared/domain/policy-errors.ts';
import { assortmentMeaningFingerprint, ruleMeaning } from '../../shared/domain/policy-fingerprint.ts';
import {
  applicabilityBindingEndFacts,
  applicabilityBindings,
  ruleRetirementFacts,
  ruleRevisions,
  SOURCE_VISIBILITY_CODE_PREFIX,
  SOURCE_VISIBILITY_PROVENANCE_PREFIX,
  stableRules,
} from '../database/schema.ts';
import { endBindingRoutine, lockBindingRoutine, requireAcceptance } from './policy-administration.service.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
type PersistenceUnavailable = InstanceType<typeof AssortmentPolicyPersistenceUnavailable>;

const unavailable = (cause?: unknown): PersistenceUnavailable => {
  const failure = new AssortmentPolicyPersistenceUnavailable({
    code: 'assortment_policy_persistence_unavailable',
    reason: 'Assortment source visibility persistence is temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const query = <Value, Failure>(effect: Effect.Effect<Value, Failure>): Effect.Effect<Value, PersistenceUnavailable> =>
  effect.pipe(Effect.mapError(unavailable));

/** A rule this call created, as the rule-created event states it. */
export interface SourceVisibilityRuleCreation {
  readonly effect: AssortmentEffect;
  readonly meaningFingerprint: string;
  readonly revisionNumber: number;
  readonly ruleRevisionId: string;
  readonly stableCode: string;
  readonly stableRuleId: string;
}

export interface SourceVisibilityBindingCreation {
  readonly bindingId: string;
  readonly revisionNumber: number;
  readonly ruleRevisionId: string;
  readonly scope: SourceProductVisibilityScope;
}

export interface SourceVisibilityChanges {
  readonly createdBindings: readonly SourceVisibilityBindingCreation[];
  readonly createdRules: readonly SourceVisibilityRuleCreation[];
  readonly effectiveAt: DateTime.Utc;
  readonly endedBindingIds: readonly string[];
  readonly provenanceRef: string;
}

export interface SourceProductVisibilityPersistence {
  readonly apply: (
    payload: SetSourceProductVisibilityPayload,
    actionInvocationId: string,
  ) => Effect.Effect<SourceVisibilityChanges, PersistenceUnavailable>;
}

type AssortmentEffect = typeof AssortmentEffectSchema.Type;

interface OwnedRule {
  readonly effect: string;
  readonly revisionNumber: number;
  readonly ruleRevisionId: string;
  readonly stableCode: string;
  readonly stableRuleId: string;
}

/**
 * The persistence of one source statement. The source owns the bindings written under its provenance; for a scope it
 * states, exactly one of them stays open and carries the stated effect. A binding written by anybody else is read by
 * nothing here and so is never ended.
 */
export const sourceProductVisibilityPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): SourceProductVisibilityPersistence => ({
  apply: Effect.fn('AssortmentSourceProductVisibility.apply')(function* apply(payload, actionInvocationId) {
    const { legalEntityId, principalId, tenantId } = scope;
    if (legalEntityId === undefined) {
      return yield* unavailable();
    }
    const provenanceRef = `${SOURCE_VISIBILITY_PROVENANCE_PREFIX}${payload.sourceRef}`;
    // One code family per source and Product, so the rules of one Product are found and locked together.
    const family = `${SOURCE_VISIBILITY_CODE_PREFIX}${assortmentMeaningFingerprint({
      productId: payload.productId,
      sourceRef: payload.sourceRef,
    }).slice(0, 48)}.`;

    const rules = yield* query(
      transaction
        .select({ stableCode: stableRules.stableCode, stableRuleId: stableRules.stableRuleId })
        .from(stableRules)
        .where(and(eq(stableRules.tenantId, tenantId), like(stableRules.stableCode, `${family}%`)))
        .orderBy(asc(stableRules.stableCode))
        .for('update'),
    );
    const ruleIds = rules.map(({ stableRuleId }) => stableRuleId);
    const revisions =
      ruleIds.length === 0
        ? []
        : yield* query(
            transaction
              .select({
                effect: ruleRevisions.effect,
                revisionNumber: ruleRevisions.revisionNumber,
                ruleRevisionId: ruleRevisions.ruleRevisionId,
                stableRuleId: ruleRevisions.stableRuleId,
              })
              .from(ruleRevisions)
              .where(and(eq(ruleRevisions.tenantId, tenantId), inArray(ruleRevisions.stableRuleId, ruleIds))),
          );
    const retired =
      ruleIds.length === 0
        ? []
        : yield* query(
            transaction
              .select({ stableRuleId: ruleRetirementFacts.stableRuleId })
              .from(ruleRetirementFacts)
              .where(
                and(eq(ruleRetirementFacts.tenantId, tenantId), inArray(ruleRetirementFacts.stableRuleId, ruleIds)),
              ),
          );
    const retiredIds = new Set(retired.map(({ stableRuleId }) => stableRuleId));
    const revisionByRule = new Map(revisions.map((revision) => [revision.stableRuleId, revision]));
    // The live rule of each effect; a rule carries one revision for its whole life.
    const usable = new Map<string, OwnedRule>(
      rules.flatMap(({ stableCode, stableRuleId }) => {
        const revision = revisionByRule.get(stableRuleId);
        return revision === undefined || retiredIds.has(stableRuleId)
          ? []
          : [[revision.effect, { ...revision, stableCode, stableRuleId }] as const];
      }),
    );

    const open = yield* query(
      transaction
        .select({
          bindingId: applicabilityBindings.applicabilityBindingId,
          channelId: applicabilityBindings.channelResourceId,
          effect: ruleRevisions.effect,
          marketId: applicabilityBindings.marketResourceId,
          retirementFactId: ruleRetirementFacts.ruleRetirementFactId,
          storefrontId: applicabilityBindings.storefrontResourceId,
        })
        .from(applicabilityBindings)
        .innerJoin(
          ruleRevisions,
          and(
            eq(ruleRevisions.tenantId, applicabilityBindings.tenantId),
            eq(ruleRevisions.ruleRevisionId, applicabilityBindings.ruleRevisionId),
          ),
        )
        .leftJoin(
          ruleRetirementFacts,
          and(
            eq(ruleRetirementFacts.tenantId, ruleRevisions.tenantId),
            eq(ruleRetirementFacts.stableRuleId, ruleRevisions.stableRuleId),
          ),
        )
        .leftJoin(
          applicabilityBindingEndFacts,
          and(
            eq(applicabilityBindingEndFacts.tenantId, applicabilityBindings.tenantId),
            eq(applicabilityBindingEndFacts.legalEntityId, applicabilityBindings.legalEntityId),
            eq(applicabilityBindingEndFacts.applicabilityBindingId, applicabilityBindings.applicabilityBindingId),
          ),
        )
        .where(
          and(
            eq(applicabilityBindings.tenantId, tenantId),
            eq(applicabilityBindings.legalEntityId, legalEntityId),
            eq(applicabilityBindings.bindingKind, 'SHARED'),
            eq(applicabilityBindings.provenanceRef, provenanceRef),
            eq(ruleRevisions.purpose, 'VISIBILITY'),
            eq(ruleRevisions.selectorKind, 'PRODUCT'),
            eq(ruleRevisions.selectorTargetResourceId, payload.productId),
            isNull(applicabilityBindingEndFacts.applicabilityBindingEndFactId),
          ),
        )
        .orderBy(asc(applicabilityBindings.effectiveFrom), asc(applicabilityBindings.applicabilityBindingId)),
    );

    const effectiveAt = yield* trustedNow.pipe(Effect.mapError(unavailable));
    const createdRules: SourceVisibilityRuleCreation[] = [];
    const createdBindings: SourceVisibilityBindingCreation[] = [];
    const endedBindingIds: string[] = [];
    const attribution = (suffix: string) => ({
      actionInvocationId,
      actorPrincipalId: principalId,
      idempotencyKey: `${actionInvocationId}:${suffix}`,
      provenanceRef,
      reason: payload.reason,
    });

    const createRule = Effect.fnUntraced(function* createRule(effect: AssortmentEffect) {
      // A retired rule accepts no new binding, so the source continues on a rule of the next number.
      const codes = `${family}${effect.toLowerCase()}.`;
      const stableCode = `${codes}${rules.filter((rule) => rule.stableCode.startsWith(codes)).length + 1}`;
      const productRef = yield* Schema.decodeUnknownEffect(CatalogProductRefSchema)({
        ...ASSORTMENT_CANONICAL_REFERENCES.product,
        resourceId: payload.productId,
        tenantId,
      }).pipe(Effect.mapError(unavailable));
      const meaningFingerprint = assortmentMeaningFingerprint(
        ruleMeaning({ effect, purpose: 'VISIBILITY', selector: { kind: 'PRODUCT', productRef } }),
      );
      const [stable] = yield* query(
        transaction
          .insert(stableRules)
          .values({ ...attribution(`rule-${effect}`), stableCode, tenantId })
          .returning({ stableRuleId: stableRules.stableRuleId }),
      );
      if (stable === undefined) {
        return yield* unavailable();
      }
      const [revision] = yield* query(
        transaction
          .insert(ruleRevisions)
          .values({
            ...attribution(`rule-${effect}`),
            effect,
            purpose: 'VISIBILITY',
            revisionNumber: 1,
            selectorKind: 'PRODUCT',
            selectorTargetOwnerModuleId: ASSORTMENT_CANONICAL_REFERENCES.product.moduleId,
            selectorTargetResourceId: payload.productId,
            selectorTargetResourceType: ASSORTMENT_CANONICAL_REFERENCES.product.resourceType,
            semanticFingerprint: meaningFingerprint,
            stableRuleId: stable.stableRuleId,
            tenantId,
          })
          .returning({ ruleRevisionId: ruleRevisions.ruleRevisionId }),
      );
      if (revision === undefined) {
        return yield* unavailable();
      }
      const rule: OwnedRule = {
        effect,
        revisionNumber: 1,
        ruleRevisionId: revision.ruleRevisionId,
        stableCode,
        stableRuleId: stable.stableRuleId,
      };
      usable.set(effect, rule);
      createdRules.push({ ...rule, effect, meaningFingerprint });
      return rule;
    });

    const openByScope = Map.groupBy(open, sourceProductVisibilityScopeKey);

    const endBinding = Effect.fnUntraced(function* endBinding(bindingId: string) {
      yield* query(transaction.invoke(lockBindingRoutine, [bindingId])).pipe(Effect.flatMap(requireAcceptance));
      yield* query(
        transaction.invoke(endBindingRoutine, [
          {
            action: actionInvocationId,
            actor: principalId,
            effectiveAt: DateTime.formatIso(effectiveAt),
            provenance: provenanceRef,
            reason: payload.reason,
            sourceVisibility: true,
            target: bindingId,
          },
        ]),
      ).pipe(Effect.flatMap(requireAcceptance));
      endedBindingIds.push(bindingId);
    });

    const openBinding = Effect.fnUntraced(function* openBinding(
      position: number,
      wanted: SourceProductVisibilityScope,
      effect: AssortmentEffect,
    ) {
      const rule = usable.get(effect) ?? (yield* createRule(effect));
      const [binding] = yield* query(
        transaction
          .insert(applicabilityBindings)
          .values({
            ...attribution(`binding-${position}`),
            bindingKind: 'SHARED',
            channelResourceId: wanted.channelId,
            effectiveFrom: DateTime.toDateUtc(effectiveAt),
            legalEntityId,
            marketResourceId: wanted.marketId ?? null,
            ruleRevisionId: rule.ruleRevisionId,
            storefrontResourceId: wanted.storefrontId ?? null,
            tenantId,
          })
          .returning({ applicabilityBindingId: applicabilityBindings.applicabilityBindingId }),
      );
      if (binding === undefined) {
        return yield* unavailable();
      }
      createdBindings.push({
        bindingId: binding.applicabilityBindingId,
        revisionNumber: rule.revisionNumber,
        ruleRevisionId: rule.ruleRevisionId,
        scope: wanted,
      });
      return yield* Effect.void;
    });

    const applyScope = Effect.fnUntraced(function* applyScope([position, wanted]: readonly [
      number,
      SourceProductVisibilityScope,
    ]) {
      const effect: AssortmentEffect = wanted.offered ? 'ALLOW' : 'DENY';
      const held = openByScope.get(sourceProductVisibilityScopeKey(wanted)) ?? [];
      // A binding of a retired rule states nothing any more, so it is replaced like a binding of the other effect.
      const kept = held.find((binding) => binding.effect === effect && binding.retirementFactId === null);
      yield* Effect.forEach(
        held.filter((candidate) => candidate !== kept),
        ({ bindingId }) => endBinding(bindingId),
        { concurrency: 1, discard: true },
      );
      if (kept === undefined) {
        yield* openBinding(position, wanted, effect);
      }
    });
    // One at a time: the writes share one transaction, and a rule one scope creates serves the next.
    yield* Effect.forEach([...payload.scopes.entries()], applyScope, { concurrency: 1, discard: true });
    return { createdBindings, createdRules, effectiveAt, endedBindingIds, provenanceRef };
  }),
});

export const sourceProductVisibilityServiceFactory = (transaction: ScopedTransaction, scope: OperationalScope) =>
  Effect.succeed(sourceProductVisibilityPersistenceForScope(transaction, scope));
