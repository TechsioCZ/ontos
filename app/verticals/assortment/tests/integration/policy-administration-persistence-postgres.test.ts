import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Exit, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  ASSORTMENT_REQUEST_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  findPostgresFailure,
  loadDatabaseIdentityConnections,
} from '@app/core-runtime';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateRulePayloadSchema,
  CreateRuleRevisionPayloadSchema,
  EndApplicabilityBindingPayloadSchema,
  ReplaceApplicabilityBindingPayloadSchema,
  RetireRulePayloadSchema,
} from '../../shared/actions/policy-administration.ts';
import { AssortmentConfigurationRequestSchema } from '../../shared/domain/governed-read-contracts.ts';
import type { OperationalScope } from '@app/core-runtime';
import {
  assortmentRelations,
  applicabilityBindingEndFacts,
  applicabilityBindings,
  ruleRetirementFacts,
  ruleRevisions,
  stableRules,
} from '../../src/database/schema.ts';
import { assortmentConfigurationReadSourceForScope } from '../../src/services/governed-configuration-read.service.ts';
import {
  assortmentMeaningFingerprint,
  assortmentPolicyPersistenceForScope,
} from '../../src/services/policy-administration.service.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { assortmentRequestTransactions, identityConnectionString } from '../support/guest-visibility-fixture.ts';

const tenantId = randomUUID();
const legalEntityId = randomUUID();
const principalId = randomUUID();
const channelRef = {
  moduleId: 'commerce.channel',
  resourceId: 'B2C',
  resourceType: 'commerce.channel.channel',
  tenantId,
} as const;
const sellingLegalEntityRef = {
  moduleId: 'party.registry',
  resourceId: legalEntityId,
  resourceType: 'party.registry.legal-entity',
  tenantId,
} as const;
const scope = {
  authBindingId: randomUUID(),
  authContextRef: `better-auth-api-key:${randomUUID()}`,
  authMethod: 'api_key',
  correlationId: randomUUID(),
  legalEntityId,
  principalId,
  tenantId,
} satisfies OperationalScope;

const instant = (value: string) => Schema.decodeUnknownSync(Schema.DateTimeUtcFromString)(value);
const at = instant('2030-01-01T00:00:00.000Z');
const later = instant('2030-02-01T00:00:00.000Z');

const InitialRuleRevisionIdSchema = Schema.String.pipe(Schema.brand('AssortmentInitialRuleRevisionId'));
const StableRuleIdSchema = Schema.String.pipe(Schema.brand('AssortmentStableRuleId'));
const RuleRevisionIdSchema = Schema.String.pipe(Schema.brand('AssortmentRuleRevisionId'));
const BindingIdSchema = Schema.String.pipe(Schema.brand('AssortmentBindingId'));
const CreatedBindingIdSchema = Schema.String.pipe(Schema.brand('AssortmentCreatedBindingId'));
const EndedBindingIdSchema = Schema.String.pipe(Schema.brand('AssortmentEndedBindingId'));

const CreateRulePersistenceSuccessSchema = Schema.Struct({
  created: Schema.Boolean,
  initialRevisionNumber: Schema.Number,
  initialRuleRevisionId: InitialRuleRevisionIdSchema,
  meaningFingerprint: Schema.String,
  stableRuleId: StableRuleIdSchema,
});
const CreateRuleRevisionPersistenceSuccessSchema = Schema.Struct({
  created: Schema.Boolean,
  meaningFingerprint: Schema.String,
  revisionNumber: Schema.Number,
  ruleRevisionId: RuleRevisionIdSchema,
});
const BindingPersistenceSuccessSchema = Schema.Struct({
  bindingId: BindingIdSchema,
  created: Schema.Boolean,
});
const ReplacementPersistenceSuccessSchema = Schema.Struct({
  createdBindingId: CreatedBindingIdSchema,
  endedBindingId: EndedBindingIdSchema,
  replaced: Schema.Boolean,
});
const EndPersistenceSuccessSchema = Schema.Struct({ ended: Schema.Boolean });
const RetirementPersistenceSuccessSchema = Schema.Struct({ retired: Schema.Boolean });

const bindingBasisFingerprint = (row: typeof applicabilityBindings.$inferSelect): string =>
  assortmentMeaningFingerprint({
    bindingKind: row.bindingKind,
    channelResourceId: row.channelResourceId,
    customerGroupResourceId: row.customerGroupResourceId,
    effectiveFrom: DateTime.formatIso(DateTime.makeUnsafe(row.effectiveFrom)),
    marketResourceId: row.marketResourceId,
    ruleRevisionId: row.ruleRevisionId,
    storefrontResourceId: row.storefrontResourceId,
    subjectKind: row.subjectKind,
    subjectResourceId: row.subjectResourceId,
  });

it.live(
  'persists the complete Assortment policy lifecycle with replay, stale-basis, conflict, and atomicity proof',
  () =>
    Effect.scoped(
      Effect.gen(function* policyAdministrationPersistenceAcceptance() {
        const connections = yield* loadDatabaseIdentityConnections({
          enrollment: defineDatabaseIdentityEnrollment([]),
          envPath: '/dev/null',
        });
        const adminClient = yield* makeTestPgClient(connections.admin.connectionString);
        const admin = yield* makeTestDatabaseFromClient(adminClient, assortmentRelations);
        // The owner service runs as the Assortment request login under a gateway scope grant, as its Actions do.
        const databases = {
          admin: yield* makeTestDatabaseFromClient(adminClient, coreRelations),
          gateway: {
            admin: adminClient,
            issuer: yield* makeTestPgClient(
              yield* identityConnectionString(connections, SHELL_GATEWAY_ISSUER_IDENTITY),
            ),
          },
          runtime: yield* makeTestDatabaseFromClient(
            yield* makeTestPgClient(yield* identityConnectionString(connections, ASSORTMENT_REQUEST_IDENTITY)),
            coreRelations,
          ),
        };
        // A request login cannot manufacture an owner scope by setting the shared runtime's session variables.
        const denied = yield* databases.runtime
          .transaction((transaction) =>
            Effect.gen(function* forgedScope() {
              yield* transaction.execute(
                sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
                'objects',
              );
              return yield* transaction.execute(
                sql`select * from assortment.lock_binding(${tenantId}::uuid, ${legalEntityId}::uuid, ${randomUUID()}::uuid)`,
                'objects',
              );
            }),
          )
          .pipe(Effect.flip);
        expect(Option.getOrUndefined(findPostgresFailure(denied))?.code).toBe('42501');
        const [authority] = yield* databases.runtime.execute(
          sql`select current_user as login,
          has_any_column_privilege(current_user, 'assortment.assortment_applicability_bindings', 'UPDATE') as mutable,
          has_any_column_privilege(current_user, 'assortment.assortment_rule_retirement_facts', 'INSERT') as direct_retirement,
          has_any_column_privilege(current_user, 'assortment.assortment_applicability_binding_end_facts', 'INSERT') as direct_end,
          has_any_column_privilege(current_user, 'assortment.assortment_closed_boundaries', 'INSERT') as direct_boundary`,
          'objects',
        );
        expect(authority).toEqual({
          direct_boundary: false,
          direct_end: false,
          direct_retirement: false,
          login: 'assortment_runtime',
          mutable: false,
        });
        const runScoped = assortmentRequestTransactions(databases, scope);
        const { legalEntityId: _seller, ...ruleScope } = scope;
        const runRule = assortmentRequestTransactions(databases, ruleScope);

        const cleanup = () =>
          admin.transaction((transaction) =>
            Effect.gen(function* cleanupOwnerRows() {
              yield* transaction.execute(sql`set local session_replication_role = 'replica'`, 'objects');
              yield* transaction
                .delete(applicabilityBindingEndFacts)
                .where(eq(applicabilityBindingEndFacts.tenantId, tenantId));
              yield* transaction.delete(applicabilityBindings).where(eq(applicabilityBindings.tenantId, tenantId));
              yield* transaction.delete(ruleRetirementFacts).where(eq(ruleRetirementFacts.tenantId, tenantId));
              yield* transaction.delete(ruleRevisions).where(eq(ruleRevisions.tenantId, tenantId));
              yield* transaction.delete(stableRules).where(eq(stableRules.tenantId, tenantId));
            }),
          );

        yield* cleanup();
        yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));

        const stableCode = `acceptance.${tenantId}`;
        const createRuleInput = yield* Schema.decodeUnknownEffect(CreateRulePayloadSchema)({
          effect: 'ALLOW',
          provenanceRef: 'acceptance:create-rule',
          purpose: 'PURCHASE',
          reason: 'Create the acceptance policy rule',
          selector: {
            kind: 'PRODUCT',
            productRef: {
              moduleId: 'commerce.catalog',
              resourceId: randomUUID(),
              resourceType: 'commerce.catalog.product',
              tenantId,
            },
          },
          stableCode,
        });
        const createInvocation = randomUUID();
        const createdRule = yield* Schema.decodeUnknownEffect(CreateRulePersistenceSuccessSchema)(
          yield* runRule((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, ruleScope).createRule({
              ...createRuleInput,
              actionInvocationId: createInvocation,
              actorPrincipalId: principalId,
              tenantId,
            }),
          ),
        );
        expect(createdRule.created).toBe(true);
        expect(createdRule.initialRevisionNumber).toBe(1);
        const storedSelectorOwner = yield* runScoped((transaction) =>
          transaction
            .select({ ownerModuleId: ruleRevisions.selectorTargetOwnerModuleId })
            .from(ruleRevisions)
            .where(eq(ruleRevisions.ruleRevisionId, createdRule.initialRuleRevisionId))
            .limit(1),
        );
        expect(storedSelectorOwner[0]?.ownerModuleId).toBe('commerce.catalog');

        const replayedRule = yield* Schema.decodeUnknownEffect(CreateRulePersistenceSuccessSchema)(
          yield* runRule((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, ruleScope).createRule({
              ...createRuleInput,
              actionInvocationId: createInvocation,
              actorPrincipalId: principalId,
              tenantId,
            }),
          ),
        );
        expect(replayedRule.created).toBe(false);
        expect(replayedRule.stableRuleId).toBe(createdRule.stableRuleId);

        const businessConflict = yield* runRule((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, ruleScope).createRule({
            ...createRuleInput,
            actionInvocationId: randomUUID(),
            actorPrincipalId: principalId,
            tenantId,
          }),
        );
        expect(businessConflict).toMatchObject({ conflict: 'BUSINESS_CODE', kind: 'conflict' });

        const stableRuleRef = {
          moduleId: 'commerce.assortment',
          resourceId: createdRule.stableRuleId,
          resourceType: 'commerce.assortment.stable-rule',
          tenantId,
        } as const;
        const revisionTwoInput = yield* Schema.decodeUnknownEffect(CreateRuleRevisionPayloadSchema)({
          effect: 'DENY',
          expectedLatestRevision: 1,
          provenanceRef: 'acceptance:create-revision',
          purpose: 'PURCHASE',
          reason: 'Create the second acceptance rule revision',
          selector: { kind: 'ALL' },
          stableRuleRef,
        });
        const revisionInvocation = randomUUID();
        const revisionTwo = yield* Schema.decodeUnknownEffect(CreateRuleRevisionPersistenceSuccessSchema)(
          yield* runRule((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, ruleScope).createRuleRevision({
              ...revisionTwoInput,
              actionInvocationId: revisionInvocation,
              actorPrincipalId: principalId,
              tenantId,
            }),
          ),
        );
        expect(revisionTwo.created).toBe(true);
        expect(revisionTwo.revisionNumber).toBe(2);

        const replayedRevision = yield* Schema.decodeUnknownEffect(CreateRuleRevisionPersistenceSuccessSchema)(
          yield* runRule((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, ruleScope).createRuleRevision({
              ...revisionTwoInput,
              actionInvocationId: revisionInvocation,
              actorPrincipalId: principalId,
              tenantId,
            }),
          ),
        );
        expect(replayedRevision.created).toBe(false);
        expect(replayedRevision.ruleRevisionId).toBe(revisionTwo.ruleRevisionId);

        const revisionInvocationConflict = yield* runRule((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, ruleScope).createRuleRevision({
            ...revisionTwoInput,
            actionInvocationId: revisionInvocation,
            actorPrincipalId: principalId,
            reason: 'Reuse the revision invocation with a different payload',
            tenantId,
          }),
        );
        expect(revisionInvocationConflict).toEqual({
          conflict: 'IDEMPOTENCY_REUSED',
          kind: 'conflict',
        });

        const staleRevision = yield* runRule((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, ruleScope).createRuleRevision({
            ...revisionTwoInput,
            actionInvocationId: randomUUID(),
            actorPrincipalId: principalId,
            expectedLatestRevision: 1,
            tenantId,
          }),
        );
        expect(staleRevision).toEqual({ kind: 'stale_basis' });

        const ruleRevisionRef = {
          ownerModuleId: 'commerce.assortment',
          revision: '2',
          sourceRef: {
            moduleId: 'commerce.assortment',
            resourceId: revisionTwo.ruleRevisionId,
            resourceType: 'commerce.assortment.rule-revision',
            tenantId,
          },
        } as const;
        const commercialScope = {
          channelRef,
          commerceMarketRef: {
            moduleId: 'commerce.market-catalog',
            resourceId: randomUUID(),
            resourceType: 'commerce.market-catalog.market',
            tenantId,
          },
          sellingLegalEntityRef,
          storefrontRef: {
            moduleId: 'commerce.storefront-registry',
            resourceId: randomUUID(),
            resourceType: 'commerce.storefront-registry.storefront-application',
            tenantId,
          },
        };
        const createBindingInput = yield* Schema.decodeUnknownEffect(CreateApplicabilityBindingPayloadSchema)({
          audience: { kind: 'SHARED' },
          commercialScope,
          effectiveFrom: DateTime.formatIso(at),
          provenanceRef: 'acceptance:create-binding',
          reason: 'Create the acceptance binding',
          ruleRevisionRef,
        });
        const bindingInvocation = randomUUID();
        const bindingResult = yield* Schema.decodeUnknownEffect(BindingPersistenceSuccessSchema)(
          yield* runScoped((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, scope).createBinding({
              ...createBindingInput,
              actionInvocationId: bindingInvocation,
              actorPrincipalId: principalId,
              legalEntityId,
              tenantId,
            }),
          ),
        );
        expect(bindingResult.created).toBe(true);

        const replayedBinding = yield* Schema.decodeUnknownEffect(BindingPersistenceSuccessSchema)(
          yield* runScoped((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, scope).createBinding({
              ...createBindingInput,
              actionInvocationId: bindingInvocation,
              actorPrincipalId: principalId,
              legalEntityId,
              tenantId,
            }),
          ),
        );
        expect(replayedBinding.created).toBe(false);
        expect(replayedBinding.bindingId).toBe(bindingResult.bindingId);

        const bindingInvocationConflict = yield* runScoped((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, scope).createBinding({
            ...createBindingInput,
            actionInvocationId: bindingInvocation,
            actorPrincipalId: principalId,
            legalEntityId,
            reason: 'Reuse the binding invocation with a different payload',
            tenantId,
          }),
        );
        expect(bindingInvocationConflict).toEqual({
          conflict: 'IDEMPOTENCY_REUSED',
          kind: 'conflict',
        });

        const oldBindingId = bindingResult.bindingId;
        const oldBindingRef = {
          moduleId: 'commerce.assortment',
          resourceId: oldBindingId,
          resourceType: 'commerce.assortment.applicability-binding',
          tenantId,
        } as const;

        // What the configuration read answers for this Binding is what a write accepts and stored.
        const { resource } = yield* Schema.decodeUnknownEffect(AssortmentConfigurationRequestSchema)({
          resource: oldBindingRef,
        });
        const { configuration } = yield* runScoped((transaction) =>
          assortmentConfigurationReadSourceForScope(transaction, scope).resolve(resource, scope),
        );
        if (configuration.kind !== 'BINDING') {
          throw new Error('Expected the Binding configuration');
        }
        expect(configuration.value.commercialScope).toEqual(commercialScope);
        expect(
          (yield* Schema.decodeUnknownEffect(CreateApplicabilityBindingPayloadSchema)({
            audience: configuration.value.audience,
            commercialScope: configuration.value.commercialScope,
            effectiveFrom: DateTime.formatIso(configuration.value.effectiveFrom),
            provenanceRef: 'acceptance:round-trip',
            reason: 'Write what the configuration read answered',
            ruleRevisionRef: configuration.value.ruleRevision,
          })).commercialScope,
        ).toEqual(createBindingInput.commercialScope);
        const [oldBinding] = yield* admin
          .select()
          .from(applicabilityBindings)
          .where(
            and(
              eq(applicabilityBindings.tenantId, tenantId),
              eq(applicabilityBindings.applicabilityBindingId, oldBindingId),
            ),
          );
        if (oldBinding === undefined) {
          throw new Error('Expected the created binding row');
        }
        const oldBindingBasis = bindingBasisFingerprint(oldBinding);

        const staleEndInput = yield* Schema.decodeUnknownEffect(EndApplicabilityBindingPayloadSchema)({
          applicabilityBindingRef: oldBindingRef,
          effectiveAt: DateTime.formatIso(at),
          expectedBasisFingerprint: '0'.repeat(64),
          provenanceRef: 'acceptance:stale-end',
          reason: 'Reject a stale end basis',
        });
        const staleEnd = yield* runScoped((transaction) =>
          assortmentPolicyPersistenceForScope(transaction, scope).endBinding({
            ...staleEndInput,
            actionInvocationId: randomUUID(),
            actorPrincipalId: principalId,
            legalEntityId,
            tenantId,
          }),
        );
        expect(staleEnd).toEqual({ kind: 'stale_basis' });

        const validReplacementForAtomicity = yield* Schema.decodeUnknownEffect(
          ReplaceApplicabilityBindingPayloadSchema,
        )({
          effectiveAt: DateTime.formatIso(later),
          existingBindingRef: oldBindingRef,
          expectedExistingBasisFingerprint: oldBindingBasis,
          proposedAudience: { kind: 'SHARED' },
          proposedCommercialScope: { channelRef, sellingLegalEntityRef },
          proposedEffectiveFrom: DateTime.formatIso(later),
          proposedRuleRevisionRef: ruleRevisionRef,
          provenanceRef: 'acceptance:atomic-failure',
          reason: 'Force the replacement insert to fail after ending the old binding',
        });
        // Inject a persistence-level fault below the Action validation boundary so the
        // database channel trim constraint rejects only the replacement insert.
        const invalidChannelRef = { ...validReplacementForAtomicity.proposedCommercialScope.channelRef };
        Object.defineProperty(invalidChannelRef, 'resourceId', { value: ' channel-with-padding ' });
        const invalidWithUntrimmedChannel = {
          ...validReplacementForAtomicity,
          proposedCommercialScope: {
            ...validReplacementForAtomicity.proposedCommercialScope,
            channelRef: invalidChannelRef,
          },
        };
        const failedReplacement = yield* Effect.exit(
          runScoped((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, scope).replaceBinding({
              ...invalidWithUntrimmedChannel,
              actionInvocationId: randomUUID(),
              actorPrincipalId: principalId,
              legalEntityId,
              tenantId,
            }),
          ),
        );
        expect(Exit.isFailure(failedReplacement)).toBe(true);
        const [oldBindingEndAfterFailure] = yield* admin
          .select()
          .from(applicabilityBindingEndFacts)
          .where(
            and(
              eq(applicabilityBindingEndFacts.tenantId, tenantId),
              eq(applicabilityBindingEndFacts.applicabilityBindingId, oldBindingId),
            ),
          );
        expect(oldBindingEndAfterFailure).toBeUndefined();

        const replacementInput = yield* Schema.decodeUnknownEffect(ReplaceApplicabilityBindingPayloadSchema)({
          effectiveAt: DateTime.formatIso(later),
          existingBindingRef: oldBindingRef,
          expectedExistingBasisFingerprint: oldBindingBasis,
          proposedAudience: { kind: 'SHARED' },
          proposedCommercialScope: { channelRef, sellingLegalEntityRef },
          proposedEffectiveFrom: DateTime.formatIso(later),
          proposedRuleRevisionRef: ruleRevisionRef,
          provenanceRef: 'acceptance:replace-binding',
          reason: 'Replace the acceptance binding atomically',
        });
        const replacementInvocation = randomUUID();
        const replacement = yield* Schema.decodeUnknownEffect(ReplacementPersistenceSuccessSchema)(
          yield* runScoped((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, scope).replaceBinding({
              ...replacementInput,
              actionInvocationId: replacementInvocation,
              actorPrincipalId: principalId,
              legalEntityId,
              tenantId,
            }),
          ),
        );
        expect(replacement.replaced).toBe(true);
        expect(replacement.endedBindingId).toBe(oldBindingId);

        const replacementReplay = yield* Schema.decodeUnknownEffect(ReplacementPersistenceSuccessSchema)(
          yield* runScoped((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, scope).replaceBinding({
              ...replacementInput,
              actionInvocationId: replacementInvocation,
              actorPrincipalId: principalId,
              legalEntityId,
              tenantId,
            }),
          ),
        );
        expect(replacementReplay.replaced).toBe(false);
        expect(replacementReplay.createdBindingId).toBe(replacement.createdBindingId);

        const replacementBindingRef = {
          ...oldBindingRef,
          resourceId: replacement.createdBindingId,
        } as const;
        const replacementBindingRows = yield* admin
          .select()
          .from(applicabilityBindings)
          .where(
            and(
              eq(applicabilityBindings.tenantId, tenantId),
              eq(applicabilityBindings.applicabilityBindingId, replacement.createdBindingId),
            ),
          );
        const [replacementBinding] = replacementBindingRows;
        if (replacementBinding === undefined) {
          throw new Error('Expected the replacement binding row');
        }
        const endInput = yield* Schema.decodeUnknownEffect(EndApplicabilityBindingPayloadSchema)({
          applicabilityBindingRef: replacementBindingRef,
          effectiveAt: DateTime.formatIso(later),
          expectedBasisFingerprint: bindingBasisFingerprint(replacementBinding),
          provenanceRef: 'acceptance:end-binding',
          reason: 'End the replacement binding',
        });
        const endInvocation = randomUUID();
        const ended = yield* Schema.decodeUnknownEffect(EndPersistenceSuccessSchema)(
          yield* runScoped((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, scope).endBinding({
              ...endInput,
              actionInvocationId: endInvocation,
              actorPrincipalId: principalId,
              legalEntityId,
              tenantId,
            }),
          ),
        );
        expect(ended.ended).toBe(true);
        const endedReplay = yield* Schema.decodeUnknownEffect(EndPersistenceSuccessSchema)(
          yield* runScoped((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, scope).endBinding({
              ...endInput,
              actionInvocationId: endInvocation,
              actorPrincipalId: principalId,
              legalEntityId,
              tenantId,
            }),
          ),
        );
        expect(endedReplay.ended).toBe(false);

        const retireInput = yield* Schema.decodeUnknownEffect(RetireRulePayloadSchema)({
          effectiveAt: DateTime.formatIso(later),
          expectedBasisFingerprint: assortmentMeaningFingerprint({
            latestRevisionId: revisionTwo.ruleRevisionId,
            latestRevisionNumber: revisionTwo.revisionNumber,
            retired: false,
            stableCode,
          }),
          provenanceRef: 'acceptance:retire-rule',
          reason: 'Retire the acceptance rule',
          stableRuleRef,
        });
        const retireInvocation = randomUUID();
        const retired = yield* Schema.decodeUnknownEffect(RetirementPersistenceSuccessSchema)(
          yield* runRule((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, ruleScope).retireRule({
              ...retireInput,
              actionInvocationId: retireInvocation,
              actorPrincipalId: principalId,
              tenantId,
            }),
          ),
        );
        expect(retired.retired).toBe(true);
        const retiredReplay = yield* Schema.decodeUnknownEffect(RetirementPersistenceSuccessSchema)(
          yield* runRule((transaction) =>
            assortmentPolicyPersistenceForScope(transaction, ruleScope).retireRule({
              ...retireInput,
              actionInvocationId: retireInvocation,
              actorPrincipalId: principalId,
              tenantId,
            }),
          ),
        );
        expect(retiredReplay.retired).toBe(false);

        const [stableCount] = yield* admin
          .select({ count: sql<number>`count(*)::integer` })
          .from(stableRules)
          .where(eq(stableRules.tenantId, tenantId));
        const [revisionCount] = yield* admin
          .select({ count: sql<number>`count(*)::integer` })
          .from(ruleRevisions)
          .where(eq(ruleRevisions.tenantId, tenantId));
        const [bindingCount] = yield* admin
          .select({ count: sql<number>`count(*)::integer` })
          .from(applicabilityBindings)
          .where(eq(applicabilityBindings.tenantId, tenantId));
        const [endCount] = yield* admin
          .select({ count: sql<number>`count(*)::integer` })
          .from(applicabilityBindingEndFacts)
          .where(eq(applicabilityBindingEndFacts.tenantId, tenantId));
        const [retirementCount] = yield* admin
          .select({ count: sql<number>`count(*)::integer` })
          .from(ruleRetirementFacts)
          .where(eq(ruleRetirementFacts.tenantId, tenantId));
        expect(stableCount?.count).toBe(1);
        expect(revisionCount?.count).toBe(2);
        expect(bindingCount?.count).toBe(2);
        expect(endCount?.count).toBe(2);
        expect(retirementCount?.count).toBe(1);
      }),
    ),
);
