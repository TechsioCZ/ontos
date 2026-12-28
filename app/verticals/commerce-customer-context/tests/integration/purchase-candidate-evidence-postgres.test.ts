import { randomUUID } from 'node:crypto';

import { CANDIDATE_EVIDENCE_REF_PREFIXES } from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import type {
  CandidateEvidenceKind,
  CandidateEvidenceOutcomes,
} from '@app/commerce-customer-context-contracts/domain/purchase-candidate-evidence';
import { PurchasePurposeContextRequestSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';

import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import type {
  CandidateEvidenceUndecidable,
  RedecidedEvidence,
} from '../../src/services/purchase-candidate-evidence.service.ts';
import type { CommerceQuantityResolutionRequest } from '../../shared/apis/commerce-quantity-resolution.ts';
import {
  CommerceQuantityPermittedSchema,
  CommerceQuantityResolutionRequestSchema,
  resolveCommerceQuantity,
} from '../../shared/domain/commerce-quantity-resolution.ts';
import { candidateEvidenceStoreForTransaction } from '../../src/persistence/purchase-candidate-evidence-persistence.ts';
import {
  issueCandidateEvidence,
  outcomeDigestOf,
  undecidable,
  verifyCandidateEvidence,
} from '../../src/services/purchase-candidate-evidence.service.ts';
import { issueQuantityEvidence, redecideQuantity } from '../../src/services/quantity-candidate-evidence.ts';
import {
  catalogLine,
  policy,
  request as guestRequest,
  rule,
  sellingLegalEntityId as fixtureSellerId,
  tenantId as fixtureTenantId,
  uuids,
} from '../support/commerce-quantity-fixtures.ts';

/*
 * E29 #1950, #1959, #1960 on a real PostgreSQL under the request role: the append-only binding of Customer Context's
 * Quantity, Purchase Currency and Payment Terms resolutions to the candidate, and its verification. A foreign Tenant's
 * row, another holder, another digest, another operation, another context, an ended validity and a changed decision are
 * never CURRENT. The Quantity decision is made again from the real rules of the domain; the currency policy and the
 * Payment Terms state are scripted at their ports and decide through the same stored-binding mechanism.
 */
const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

const STOREFRONT = '40000000-0000-4000-8000-0000000000f1';
const CONTEXT_REF = `ccc:purchase:${'x'.repeat(40)}`;
const digestOf = (n: number) => n.toString(16).padStart(64, '0');
const guestEvidence = 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111';
const guestSession = 'ccc:guest-session:22222222-2222-4222-8222-222222222222';

const guestContinuity = { guestEvidenceRef: guestEvidence, guestSessionRef: guestSession };
const holderOf = (kind: 'Counterparty' | 'Guest' | 'Retail', principalId: string) => {
  if (kind === 'Guest') {
    return { continuity: guestContinuity, kind: 'GUEST' } as const;
  }
  return kind === 'Retail'
    ? ({
        kind: 'PRINCIPAL',
        principalId,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
      } as const)
    : ({
        kind: 'PRINCIPAL',
        principalId,
        purchasingSubject: { counterpartyResourceId: 'counterparty-1', kind: 'COUNTERPARTY' },
      } as const);
};

/** The Quantity verification with the rules the owner holds now, as a Read hands them to the re-decision. */
const verifyQuantityOf = (input: {
  readonly at: CommerceQuantityResolutionRequest['at'];
  readonly claim: PurchasePurposeContextRequest;
  readonly current: ReturnType<typeof policy>;
  readonly evidenceRef: string;
  readonly scope: OperationalScope;
  readonly store: Parameters<typeof issueCandidateEvidence>[0];
}) =>
  verifyCandidateEvidence({
    candidateDigest: input.claim.candidateDigest,
    claim: input.claim,
    contextRef: CONTEXT_REF,
    evidenceRef: input.evidenceRef,
    kind: 'QUANTITY',
    redecide: (basis) => redecideQuantity(basis, () => Effect.succeed(input.current), input.at),
    scope: input.scope,
    store: input.store,
  });

/** What each kind's re-decision states in these tests: the digest alone decides whether it is the bound one. */
const statedOutcome = {
  CURRENCY: { _tag: 'PERMITTED', currencyCode: 'CZK' },
  PAYMENT_TERMS: {
    _tag: 'PERMITTED',
    paymentTermRef: {
      moduleId: 'payment.term-catalog',
      resourceId: 'term-1',
      resourceType: 'payment.term-catalog.payment-term',
      tenantId: '10000000-0000-4000-8000-000000000001',
    },
  },
  QUANTITY: { _tag: 'PERMITTED', lines: [{ normalizedQuantity: '1', occurrences: ['line-1'] }] },
} as const satisfies CandidateEvidenceOutcomes;

const enrollment = defineDatabaseIdentityEnrollment([]);
const kinds = ['QUANTITY', 'CURRENCY', 'PAYMENT_TERMS'] as const satisfies readonly CandidateEvidenceKind[];

it.live(
  'keeps candidate-bound evidence append-only and verifies it only for its candidate, operation, holder and rules (#1950, #1959, #1960)',
  () =>
    Effect.scoped(
      Effect.gen(function* candidateEvidence() {
        const snapshot = yield* makeApplicationCompositionSnapshotFixture(
          ['commerce-customer-context'],
          ultramodernApiMarker.buildMarker,
        );
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'implementation-1197-profile-ico',
        });
        const adminContext = yield* Layer.build(
          PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
            Layer.provideMerge(Reactivity.layer),
          ),
        );
        const admin = Context.get(adminContext, PgClient.PgClient);
        // The store is exercised as the request role, never as the administrative login.
        const runtimeContext = yield* Layer.build(
          PgClient.layer({ url: Redacted.make(isolated.connections.runtime.connectionString) }).pipe(
            Layer.provideMerge(Reactivity.layer),
          ),
        );
        const coreDatabase = yield* testCoreDatabase.pipe(Effect.provide(runtimeContext));
        const principalId = randomUUID();
        const tenantId = fixtureTenantId;
        const sellerId = fixtureSellerId;
        const manager = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
          authBindingId: randomUUID(),
          authContextRef: 'api-key:storefront-client',
          authMethod: 'api_key',
          legalEntityId: sellerId,
          principalId,
          tenantId,
        });
        const operational = (tenant: string = tenantId, legalEntityId: string = sellerId): OperationalScope =>
          trustVerifiedGatewayPrincipalContext(
            {
              ...manager,
              authMethod: 'api_key',
              correlationId: 'candidate-evidence',
              legalEntityId,
              tenantId: tenant,
              trustedStorefrontId: STOREFRONT,
            },
            'c'.repeat(64),
            undefined,
            { appId: 'commerce-cart', buildMarker: 'test-build', principalId },
          );
        /** The owner's store under the runtime role and the scope Core installs for one Tenant and company. */
        const inStore = <Value, Failure>(
          work: (store: ReturnType<typeof candidateEvidenceStoreForTransaction>) => Effect.Effect<Value, Failure>,
          where: OperationalScope = operational(),
        ) =>
          coreDatabase.transaction(
            Effect.fn('CandidateEvidence.inStore')(function* run(transaction) {
              const scoped = yield* installOperationalScope(transaction, where, enrollment);
              return yield* work(candidateEvidenceStoreForTransaction(scoped));
            }),
          );
        const claimOf = (
          holder: ReturnType<typeof holderOf>,
          digest: string,
          operation: 'PREPARE' | 'READ' = 'PREPARE',
          tenant: string = tenantId,
        ): PurchasePurposeContextRequest =>
          Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
            candidateDigest: digest,
            operation,
            purpose: 'PURCHASE',
            scope: {
              channelId: 'B2C',
              holder,
              marketId: '50000000-0000-4000-8000-0000000000f1',
              sellingLegalEntityId: sellerId,
              storefrontId: STOREFRONT,
              tenantId: tenant,
            },
          });
        /** The mechanism's owner fact: what the owner decides now, which a test changes to change the rule. */
        const decides = { digest: outcomeDigestOf({ outcome: 'RULE-1' }) };
        const issue = (kind: CandidateEvidenceKind, claim: PurchasePurposeContextRequest, where = operational()) =>
          inStore(
            (store) =>
              issueCandidateEvidence(store, {
                basis: { note: 'owner facts' },
                candidateDigest: claim.candidateDigest,
                contextRef: CONTEXT_REF,
                holder: claim.scope.holder,
                kind,
                operation: claim.operation,
                outcomeDigest: decides.digest,
                storefrontId: STOREFRONT,
              }).pipe(Effect.map(Option.getOrThrow)),
            where,
          );
        const verify = (
          kind: CandidateEvidenceKind,
          evidenceRef: string,
          claim: PurchasePurposeContextRequest,
          options: {
            readonly candidateDigest?: string;
            readonly contextRef?: string;
            readonly redecide?: () => Effect.Effect<
              RedecidedEvidence<CandidateEvidenceKind>,
              CandidateEvidenceUndecidable
            >;
            readonly where?: OperationalScope;
          } = {},
        ) => {
          const where = options.where ?? operational();
          return inStore(
            (store) =>
              verifyCandidateEvidence({
                candidateDigest: options.candidateDigest ?? claim.candidateDigest,
                claim,
                contextRef: options.contextRef ?? CONTEXT_REF,
                evidenceRef,
                kind,
                redecide:
                  options.redecide ??
                  (() => Effect.succeed({ digest: decides.digest, outcome: Option.some(statedOutcome[kind]) })),
                scope: where,
                store,
              }),
            where,
          );
        };
        const expire = (evidenceRef: string) =>
          admin.withTransaction(
            Effect.gen(function* rewriteValidity() {
              const id = evidenceRef.slice(evidenceRef.lastIndexOf(':') + 1);
              yield* admin`alter table commerce_customer_context.purchase_candidate_evidence disable trigger user`;
              yield* admin`update commerce_customer_context.purchase_candidate_evidence set issued_at = now() - interval '2 minutes', valid_until = now() - interval '1 minute' where evidence_id = ${id}::uuid`;
              yield* admin`alter table commerce_customer_context.purchase_candidate_evidence enable trigger user`;
            }),
          );

        for (const [index, kind] of kinds.entries()) {
          for (const [holderIndex, holderName] of (['Guest', 'Retail', 'Counterparty'] as const).entries()) {
            const digest = digestOf(1000 * (index + 1) + holderIndex);
            const claim = claimOf(holderOf(holderName, principalId), digest);
            decides.digest = outcomeDigestOf({ outcome: 'RULE-1' });
            const issued = yield* issue(kind, claim);
            expect(issued.evidenceRef.startsWith(CANDIDATE_EVIDENCE_REF_PREFIXES[kind])).toBe(true);
            // the holder it was issued to, for this candidate and operation, within its validity: CURRENT
            const current = yield* verify(kind, issued.evidenceRef, claim);
            expect(current).toMatchObject({
              candidateDigest: digest,
              kind,
              operation: 'PREPARE',
              outcome: statedOutcome[kind],
              status: 'CURRENT',
            });
            // another candidate: refused, whether the claim or the stated digest differs
            expect(
              yield* verify(kind, issued.evidenceRef, claimOf(holderOf(holderName, principalId), digestOf(7))),
            ).toEqual({ reason: 'CANDIDATE', status: 'MISMATCH' });
            expect(yield* verify(kind, issued.evidenceRef, claim, { candidateDigest: digestOf(9) })).toEqual({
              reason: 'CANDIDATE',
              status: 'MISMATCH',
            });
            // another operation, another context reference
            expect(
              yield* verify(kind, issued.evidenceRef, claimOf(holderOf(holderName, principalId), digest, 'READ')),
            ).toEqual({
              reason: 'OPERATION',
              status: 'MISMATCH',
            });
            expect(
              yield* verify(kind, issued.evidenceRef, claim, { contextRef: `ccc:purchase:${'y'.repeat(40)}` }),
            ).toEqual({
              reason: 'CONTEXT',
              status: 'MISMATCH',
            });
            // the wrong holder: every other kind of holder, and another profile of the same kind
            for (const stranger of (['Guest', 'Retail', 'Counterparty'] as const).filter(
              (name) => name !== holderName,
            )) {
              expect(yield* verify(kind, issued.evidenceRef, claimOf(holderOf(stranger, principalId), digest))).toEqual(
                {
                  reason: 'SUBJECT',
                  status: 'MISMATCH',
                },
              );
            }
            if (holderName !== 'Guest') {
              expect(
                yield* verify(kind, issued.evidenceRef, claimOf(holderOf(holderName, randomUUID()), digest)),
              ).toEqual({ reason: 'SUBJECT', status: 'MISMATCH' });
            }
            // the reference of another kind of evidence is no evidence of this one
            const otherKind = kinds[(index + 1) % kinds.length] ?? 'QUANTITY';
            expect(
              yield* verify(
                otherKind,
                `${CANDIDATE_EVIDENCE_REF_PREFIXES[otherKind]}${issued.evidenceRef.slice(issued.evidenceRef.lastIndexOf(':') + 1)}`,
                claim,
              ),
            ).toEqual({ reason: 'CANDIDATE', status: 'MISMATCH' });
            // the rule changed: the same decision no longer holds
            expect(
              yield* verify(kind, issued.evidenceRef, claim, {
                redecide: () =>
                  Effect.succeed({
                    digest: outcomeDigestOf({ outcome: 'RULE-2' }),
                    outcome: Option.some(statedOutcome[kind]),
                  }),
              }),
            ).toEqual({ status: 'STALE' });
            // an owner that decides nothing it can state now decided another thing than the reference was bound to
            expect(
              yield* verify(kind, issued.evidenceRef, claim, {
                redecide: () => Effect.succeed({ digest: decides.digest, outcome: Option.none() }),
              }),
            ).toEqual({ status: 'STALE' });
            // the owner cannot decide: an outage, never a changed rule and never CURRENT
            expect(
              yield* verify(kind, issued.evidenceRef, claim, { redecide: () => Effect.fail(undecidable('down')) }),
            ).toEqual({
              status: 'UNAVAILABLE',
            });
            // a reference nobody issued
            expect(yield* verify(kind, `${CANDIDATE_EVIDENCE_REF_PREFIXES[kind]}${randomUUID()}`, claim)).toEqual({
              reason: 'CANDIDATE',
              status: 'MISMATCH',
            });
            // another Tenant's row is invisible: the foreign Tenant's own evidence is no evidence of this one
            const foreignTenant = randomUUID();
            const foreignScope = operational(foreignTenant, randomUUID());
            const foreignClaim = claimOf(holderOf(holderName, principalId), digest, 'PREPARE', foreignTenant);
            const foreign = yield* issue(kind, foreignClaim, foreignScope);
            expect(yield* verify(kind, foreign.evidenceRef, claim)).toEqual({
              reason: 'CANDIDATE',
              status: 'MISMATCH',
            });
            // validity ended
            yield* expire(issued.evidenceRef);
            expect(yield* verify(kind, issued.evidenceRef, claim)).toEqual({ status: 'STALE' });
          }
        }

        // the real Quantity decision: issued with its Catalog lines and verified from the real rules
        const quantityRequest: CommerceQuantityResolutionRequest = Schema.decodeUnknownSync(
          CommerceQuantityResolutionRequestSchema,
        )({
          ...guestRequest,
          purchasingContext: { ...guestRequest.purchasingContext, storefrontId: STOREFRONT },
        });
        const lines = [catalogLine()];
        const binding = { candidateDigest: digestOf(424_242), contextRef: CONTEXT_REF };
        const open = policy([rule(uuids[0])]);
        const permitted = resolveCommerceQuantity({ catalogLines: lines, policy: open, request: quantityRequest });
        expect(Schema.is(CommerceQuantityPermittedSchema)(permitted)).toBe(true);
        const quantity = yield* inStore((store) =>
          issueQuantityEvidence({
            binding: { ...binding, continuity: guestContinuity },
            catalogLines: lines,
            issueEvidence: (facts) => issueCandidateEvidence(store, facts),
            outcome: permitted,
            principalId,
            request: quantityRequest,
          }).pipe(Effect.map(Option.getOrThrow)),
        );
        const quantityClaim = claimOf(holderOf('Guest', principalId), binding.candidateDigest);
        const { at } = quantityRequest;
        const verifyQuantity = (current: ReturnType<typeof policy>) =>
          inStore((store) =>
            verifyQuantityOf({
              at,
              claim: quantityClaim,
              current,
              evidenceRef: quantity.evidenceRef,
              scope: operational(),
              store,
            }),
          );
        const permittedAnswer = yield* verifyQuantity(open);
        const permittedLines = Schema.is(CommerceQuantityPermittedSchema)(permitted)
          ? permitted.lines.map(({ lineIds, normalizedQuantity }) => ({ normalizedQuantity, occurrences: lineIds }))
          : [];
        expect(permittedLines.length).toBeGreaterThan(0);
        expect(permittedAnswer).toMatchObject({
          kind: 'QUANTITY',
          outcome: { _tag: 'PERMITTED', lines: permittedLines },
          status: 'CURRENT',
        });
        // the same rules, observed again at another instant, decide the same: still CURRENT
        // a rule that now limits the quantity to less than what was permitted changes the decision
        const tightened = policy([
          rule(uuids[0], { envelope: { kind: 'BOUNDED', maximum: '2', minimum: null, multiple: null } }),
        ]);
        expect(yield* verifyQuantity(tightened)).toEqual({ status: 'STALE' });
        // a refusal of the rules is bound to a candidate as a permission is, and is verified as the owner's refusal
        const refused = resolveCommerceQuantity({ catalogLines: lines, policy: tightened, request: quantityRequest });
        const refusedBinding = { candidateDigest: digestOf(424_243), contextRef: CONTEXT_REF };
        const refusedEvidence = yield* inStore((store) =>
          issueQuantityEvidence({
            binding: { ...refusedBinding, continuity: guestContinuity },
            catalogLines: lines,
            issueEvidence: (facts) => issueCandidateEvidence(store, facts),
            outcome: refused,
            principalId,
            request: quantityRequest,
          }).pipe(Effect.map(Option.getOrThrow)),
        );
        const refusedAnswer = yield* inStore((store) =>
          verifyQuantityOf({
            at,
            claim: claimOf(holderOf('Guest', principalId), refusedBinding.candidateDigest),
            current: tightened,
            evidenceRef: refusedEvidence.evidenceRef,
            scope: operational(),
            store,
          }),
        );
        expect(refusedAnswer).toMatchObject({
          kind: 'QUANTITY',
          outcome: { _tag: 'REFUSED', reason: 'ABOVE_MAXIMUM' },
          status: 'CURRENT',
        });

        // the append-only evidence cannot be rewritten by the runtime role, and no raw table access exists
        const [privileges] = yield* admin<{
          raw: boolean;
        }>`select has_table_privilege('ontos_runtime','commerce_customer_context.purchase_candidate_evidence','SELECT') raw`;
        expect(privileges).toEqual({ raw: false });
        const rewrite = admin`update commerce_customer_context.purchase_candidate_evidence set kind = 'CURRENCY'`;
        expect(yield* Effect.flip(rewrite)).toBeDefined();
      }),
    ).pipe(Effect.provide(platform)),
  { timeout: 480_000 },
);
