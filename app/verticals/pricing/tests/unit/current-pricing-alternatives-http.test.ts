import {
  PricingPurchaseContextVerificationRequestSchema,
  PricingPurchaseContextVerificationResponseSchema,
} from '@app/commerce-customer-context/api/pricing-purchase-context-verification';
import {
  defineTenantModuleEntrypoint,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  projectOntosModuleOperationContracts,
  readModuleOperationRequirement,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import {
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
} from '@app/core-runtime/auth/gateway-assertion-redemption';
import {
  ActiveApplicationCompositionSnapshotSchema,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import {
  makeModuleContractFixture,
  makePublishedApplicationCompositionSnapshotFixture,
} from '@app/core-runtime/testing/module-contract';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { CurrentPricingAlternativesRequestSchema } from '@app/pricing-contracts/current-pricing-alternatives';
import { CurrentPricingDecisionRequestSchema } from '@app/pricing-contracts/current-pricing-decision';
import { PricingCommercialTotalSafeProjectionSchema } from '@app/pricing-contracts/domain/commercial-total';
import {
  PricingCustomerContextPurchaseFenceSourceSchema,
  PricingSetBackedMaterialEvidenceFenceSourceSchema,
} from '@app/pricing-contracts/domain/material-evidence';
import type { PricingLine } from '@app/pricing-contracts/pricing-decision';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { NodeCrypto } from '@effect/platform-node';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { assert, expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { currentPricingAlternativesReadApiLive } from '../../api/current-pricing-alternatives-read-server.ts';
import { pricingApi } from '../../shared/api.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { currentPricingAlternativesRequirements } from '../../src/integrations/pricing-operation-requirements.ts';
import { CurrentPricingDecisionEvaluationFactory } from '../../src/services/current-pricing-decision-evaluation.service.ts';
import { CurrentPricingDecisionCustomerContextGatewayIssuer } from '../../src/services/current-pricing-decision-subject-authority.service.ts';
import { pricingExternalOwnerEvidenceValidationService } from '../../src/services/external-owner-evidence-validation.service.ts';
import { pricingManifest } from '../../vertical.manifest.ts';
import { pricingRegistration } from '../../vertical.registration.ts';
import { makeIssue788CommercialTotal, makeIssue788MaterialEvidence } from './support/issue-788-confirmation.fixture.ts';
import {
  unitPriceCalculationAttempt,
  unitPriceFixtureEffectiveAt,
  unitPriceFixtureTenantId,
} from './support/unit-price-calculation.fixture.ts';

const sellingLegalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'better-auth-session:ontos.commerce.portal.better-auth.v1:unit',
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  authMethod: 'session',
  legalEntityId: sellingLegalEntityId,
  principalId: '11111111-2222-4333-8444-555555555555',
  tenantId: unitPriceFixtureTenantId,
  trustedStorefrontId: 'commerce-storefront',
});
const pricing = makeModuleContractFixture({
  appId: 'pricing',
  buildMarker: ultramodernApiMarker.buildMarker,
  moduleId: pricingManifest.module.id,
});
const operations = projectOntosModuleOperationContracts(pricingManifest);
const { requirements } = pricingManifest;
if (requirements === undefined) {
  throw new Error('Pricing must declare its owner operations');
}
const providerContracts = (
  [
    ['commerce-customer-context', 'commerce.customer-context'],
    ['price-group-catalog', 'pricing.price-group-catalog'],
    ['catalog', 'commerce.catalog'],
    ['commerce-market-catalog', 'commerce.market-catalog'],
    ['promotion', 'commerce.promotion'],
  ] as const
).map(([appId, moduleId]) => {
  const provider = makeModuleContractFixture({ appId, moduleId });
  const keys = new Set(
    requirements.operations
      .filter((item) => item.provider.moduleId === moduleId && item.key.includes('current-pricing-alternatives-'))
      .map((item) => item.provider.entrypointKey),
  );
  const operationContracts = [...keys].map((entrypointKey) => ({
    apiKey: `${moduleId}.current`,
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'protected' },
      entrypointKey,
      moduleKey: moduleId,
      role: 'api',
    }),
    operationKey: entrypointKey,
    schemaVersion: '1',
  }));
  return {
    ...provider,
    manifest: {
      ...provider.manifest,
      publicSurface: {
        ...provider.manifest.publicSurface,
        api: [{ key: `${moduleId}.current`, operationKeys: [...keys] }],
        operationContracts,
      },
    },
  };
});
const receiverDeployment = { appId: 'shell-super-app', buildMarker: 'pricing-test-shell' } as const;
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const composition = makePublishedApplicationCompositionSnapshotFixture({
  contractInputs: [
    ...providerContracts,
    {
      ...pricing,
      manifest: {
        ...pricing.manifest,
        publicSurface: {
          ...pricing.manifest.publicSurface,
          api: operations.map(({ apiKey, operationKey }) => ({ key: apiKey, operationKeys: [operationKey] })),
          operationContracts: operations,
        },
        requirements,
      },
    },
  ],
  publishedShellRuntime: {
    document: json({
      contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
      coreCapabilities: requirements.coreCapabilities,
      deployment: receiverDeployment,
      schemaVersion: '2',
    }),
    receiverDeployment,
  },
  validityMs: 300_000,
});
const purchaseFor = (lines: readonly PricingLine[]) => {
  const subject = {
    authorizationSubject: { kind: 'RETAIL' as const },
    kind: 'PROFILE' as const,
    profileRef: {
      moduleId: 'commerce.customer-context',
      resourceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId: principal.tenantId,
    },
  };
  return Schema.decodeSync(CurrentPricingDecisionRequestSchema)({
    decision: {
      commercialScope: { channelId: 'B2C', marketId: 'cz-launch', sellingLegalEntityId },
      currencyCode: 'CZK',
      lines,
      monetaryBoundary: 'PRE_TAX',
      operationTime: unitPriceFixtureEffectiveAt,
      purchasingContext: {
        accessDecision: { decisionRef: 'access:1696', decisionRevision: '1' },
        actor: { kind: 'PRINCIPAL', principalId: principal.principalId },
        commercialSettingsDecision: { decisionRef: 'settings:1696', decisionRevision: '1' },
        contextRef: 'purchase:1696',
        contextRevision: '1',
        currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency:1696', resolutionRevision: '1' },
        subject,
      },
      tenantId: principal.tenantId,
    },
    subject,
  });
};

const relabel = <A extends { readonly occurrenceId: string }>(lines: readonly A[], occurrenceId: string) =>
  lines.map((published) => ({ ...published, occurrenceId }));

const decodeVerification = Schema.decodeUnknownSync(
  Schema.fromJsonString(PricingPurchaseContextVerificationRequestSchema),
);
const unexpected = () => Effect.die('Unexpected unscoped evaluation or owner SQL');

it.live(
  'redeems direct portal assertions, publishes only after both fences and withholds the set on denial or replay',
  () =>
    Effect.scoped(
      Effect.gen(function* alternativesHttp() {
        const snapshot = yield* composition;
        const { revision } = snapshot.composition;
        const correlationId = 'pricing-alternatives-http';
        const harness = yield* makeReadTestHarness({
          access: 'allowed',
          applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
          compositionRevision: revision,
          executeOwnerQuery: unexpected,
          expectedDeployment: ultramodernApiMarker,
          operationTime: DateTime.toDateUtc(DateTime.makeUnsafe(unitPriceFixtureEffectiveAt)),
          ownerAuthorizationDecision: 'allowed',
          ownerRegistration: pricingRegistration,
          scope: { ...principal, correlationId },
        }).pipe(Effect.provideContext(yield* Layer.build(NodeCrypto.layer)));
        const issuer = 'https://shell.pricing.test';
        const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
        const jwk = {
          ...(yield* Effect.promise(() => exportJWK(publicKey))),
          alg: 'EdDSA',
          kid: 'pricing',
          use: 'sig',
        };
        const configuration = Layer.mergeAll(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ONTOS_GATEWAY_ISSUER: issuer,
              ONTOS_GATEWAY_PUBLIC_JWKS: json({ keys: [jwk] }),
            }),
          ),
          Layer.succeed(ActiveApplicationCompositionSource, {
            load: Effect.succeed(
              yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(snapshot),
            ),
          }),
        );
        const now = yield* DateTime.now;
        const issuedAt = DateTime.toEpochSeconds(now);
        const sign = (jti: string, identity = principal) =>
          Effect.promise(() =>
            new SignJWT({
              compositionRevision: revision,
              principal: identity,
              targetBuildMarker: ultramodernApiMarker.buildMarker,
              ver: 2,
            })
              .setProtectedHeader({ alg: 'EdDSA', kid: jwk.kid, typ: 'JWT' })
              .setIssuer(issuer)
              .setAudience('pricing')
              .setSubject(principal.principalId)
              .setIssuedAt(issuedAt)
              .setExpirationTime(issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
              .setJti(jti)
              .sign(privateKey),
          );
        const redeemed = new Set<string>();
        const requests: (typeof PricingPurchaseContextVerificationRequestSchema.Type)[] = [];
        const events: string[] = [];
        const answer: typeof globalThis.fetch = (input, init) => {
          const body = init?.body;
          const request = decodeVerification(ArrayBuffer.isView(body) ? new TextDecoder().decode(body) : body);
          requests.push(request);
          expect(new Request(input, init).headers.get('authorization')).toBe(`Bearer owner-${requests.length}`);
          events.push(`verify:${requests.length}`);
          const response = Schema.decodeSync(PricingPurchaseContextVerificationResponseSchema)(
            requests.length === 4
              ? {
                  outcome: 'PURCHASE_CONTEXT_MISMATCH',
                  reason: 'PROFILE_NOT_AUTHORIZED',
                  request,
                }
              : {
                  evidence: {
                    currentness: {
                      evaluatedAt: request.operationTime,
                      observedAt: request.operationTime,
                      validFrom: request.operationTime,
                      validTo: null,
                    },
                    ownerRef: request.purchasingContext.contextRef,
                    ownerRevisionRef: request.purchasingContext.contextRevision,
                    subjectAuthority: {
                      actorPrincipalId: principal.principalId,
                      kind: 'PROFILE',
                      partyAuthorityRef: 'party.registry.party:1696',
                      partyAuthorityRevisionRef: 'party.registry.party:1696:4',
                      subject: request.subject,
                      subjectAuthorityRef: 'commerce.customer-context.profile:1696',
                      subjectAuthorityRevisionRef: 'commerce.customer-context.profile:1696:12',
                    },
                    verificationRef: `verification:${requests.length}`,
                    verifiedScope: {
                      channelId: request.purchasingContext.channelId,
                      legalEntityId: sellingLegalEntityId,
                      marketId: request.purchasingContext.marketId,
                      tenantId: request.tenantId,
                    },
                  },
                  outcome: 'PURCHASE_CONTEXT_VERIFIED',
                  request,
                },
          );
          return Promise.resolve(Response.json(response));
        };
        const boundary = DateTime.formatIso(DateTime.addDuration(now, '1 hour'));
        const attempts = yield* Effect.forEach(['A', 'B'], (occurrenceId) =>
          unitPriceCalculationAttempt({ occurrenceId, priceAmount: '100', quantity: '1', tiers: [] }),
        );
        const first = yield* makeIssue788CommercialTotal('19.99');
        const second = yield* makeIssue788CommercialTotal('24.99');
        const ports = Layer.mergeAll(
          pricingExternalOwnerEvidenceValidationService,
          Layer.succeed(GatewayAssertionRedemptionService, {
            consume: ({ jti }) =>
              Effect.suspend(() => {
                if (redeemed.has(jti)) {
                  return Effect.fail(new GatewayAssertionReplayError({ reason: 'Already redeemed' }));
                }
                redeemed.add(jti);
                return Effect.void;
              }),
          }),
          Layer.succeed(FetchHttpClient.Fetch, answer),
          Layer.succeed(CurrentPricingDecisionCustomerContextGatewayIssuer, {
            issue: (input) => {
              expect(input.principal.principalId).toBe(principal.principalId);
              expect(input.compositionRevision).toBe(revision);
              expect(input.audience).toBe('commerce-customer-context');
              return Effect.succeed({
                baseUrl: new URL('https://owner.example.test'),
                credential: Redacted.make(`Bearer owner-${requests.length + 1}`),
              });
            },
          }),
          // Only the calculation and owner replay answers are scripted. The registered service constructs
          // its transaction-scoped adapters and verifies both purchase authorities before entering here.
          Layer.succeed(CurrentPricingDecisionEvaluationFactory, {
            make: () => ({ evaluate: unexpected }),
            makeScoped: (_source, _gateway, activeRevision, scope, declared) => {
              expect(harness.openConnections()).toBeGreaterThan(0);
              expect(activeRevision).toBe(revision);
              expect(declared).toBe(currentPricingAlternativesRequirements);
              return {
                confirmThrough: ({ commercialTotal }) => {
                  events.push(`confirm:${commercialTotal.decision.lines[0]?.occurrenceId}`);
                  return Effect.succeed(unitPriceFixtureEffectiveAt);
                },
                evaluation: {
                  evaluate: ({ decision, subject }, trusted) =>
                    Effect.gen(function* evaluateChoice() {
                      for (const key of Object.values(currentPricingAlternativesRequirements)) {
                        const fact = yield* readModuleOperationRequirement(key, scope).pipe(Effect.orDie);
                        expect(fact.compositionRevision).toBe(revision);
                      }
                      const [line] = decision.lines;
                      assert(line !== undefined);
                      const { occurrenceId } = line;
                      events.push(`evaluate:${occurrenceId}`);
                      const request = requests[occurrenceId === 'A' ? 0 : 1];
                      assert(request !== undefined);
                      const total = occurrenceId === 'A' ? first : second;
                      const value = total.pricingNetCommercialTotal;
                      const commercialTotal = {
                        ...total,
                        decision,
                        publishedLines: relabel(total.publishedLines, occurrenceId),
                      };
                      const material = makeIssue788MaterialEvidence(commercialTotal);
                      const externalOwnerEvidence = { ...material.externalOwnerEvidence, decision, subject };
                      const [selection] = externalOwnerEvidence.catalogSelections;
                      assert(selection !== undefined);
                      const quantityBasis = attempts[occurrenceId === 'A' ? 0 : 1]?.quantityBasis;
                      assert(quantityBasis?.outcome === 'NO_CONVERSION_REQUIRED');
                      const compatibility = quantityBasis.evidence;
                      const handoff = line.catalog;
                      const catalogSource = yield* Schema.decodeUnknownEffect(
                        PricingSetBackedMaterialEvidenceFenceSourceSchema,
                      )({
                        sourceEvidence: selection.sourceEvidence,
                        verificationMaterial: {
                          compatibilityRequest: {
                            effectiveAt: handoff.evidence.assessedAt,
                            handoff,
                            price: {
                              quantity: line.pricingBasis.quantity,
                              quantityBasis: { ...handoff.quantityBasis, unitRef: line.pricingBasis.unitRef },
                            },
                          },
                          compatibilityResponse: {
                            ...compatibility,
                            completeness: handoff.completeness,
                            currentness: { ...compatibility.currentness, validUntil: boundary },
                            currentnessEvidence: { ...compatibility.currentnessEvidence, validUntil: boundary },
                          },
                          handoff,
                          kind: 'CATALOG_LINE_AUTHORITY',
                          line,
                          request: {
                            amount: handoff.quantity.requested,
                            purpose: 'PRICING',
                            selection: handoff.selection,
                          },
                        },
                      });
                      const projection = yield* Schema.decodeEffect(PricingCommercialTotalSafeProjectionSchema)({
                        candidateRef: total.candidateRef,
                        currencyCode: 'CZK',
                        lines: [{ occurrenceId, publishedLineValue: value }],
                        monetaryBoundary: 'PRE_TAX',
                        pricingNetCommercialTotal: value,
                      });
                      return {
                        commercialTotal,
                        kind: 'PRICE_RESOLVED' as const,
                        materialEvidence: {
                          ...material,
                          externalOwnerEvidence,
                          sourceEvidence: {
                            ...material.sourceEvidence,
                            externalOwnerEvidence,
                            ownerFenceRequest: {
                              candidateRef: total.candidateRef,
                              decision,
                              effectiveAt: decision.operationTime,
                              evaluatedAt: material.validatedAt,
                              requestedAt: decision.operationTime,
                              sources: [
                                catalogSource,
                                yield* Schema.decodeUnknownEffect(PricingCustomerContextPurchaseFenceSourceSchema)({
                                  verificationMaterial: {
                                    evidence: trusted.purchaseContextEvidence,
                                    kind: 'CUSTOMER_CONTEXT_PURCHASE_AUTHORITY' as const,
                                    request,
                                  },
                                }),
                              ],
                              subject,
                            },
                          },
                        },
                        projection,
                      };
                    }).pipe(Effect.orDie),
                },
              };
            },
          }),
        );
        const api = HttpApi.make('PricingApi').add(pricingApi.groups.currentPricingAlternatives);
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            HttpRouter.toWebHandler(
              HttpApiBuilder.layer(api).pipe(
                Layer.provide(currentPricingAlternativesReadApiLive),
                Layer.provideMerge(RequestSchemaProblemLive),
                Layer.provideMerge(ActionPrincipalVerifierLive.pipe(Layer.provide(configuration))),
                Layer.provideMerge(Layer.mergeAll(harness.layer, ports, NodeCrypto.layer, HttpServer.layerServices)),
              ),
              { disableLogger: true },
            ),
          ),
          (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
        );
        const purchases = attempts.map(({ line }) =>
          purchaseFor([
            {
              ...line,
              catalog: {
                ...line.catalog,
                completeness: { ...line.catalog.completeness, nextApplicabilityBoundary: boundary },
                evidence: { ...line.catalog.evidence, validUntil: boundary },
              },
            },
          ]),
        );
        const body = yield* Schema.encodeEffect(Schema.fromJsonString(CurrentPricingAlternativesRequestSchema))({
          purchases,
        });
        const post = (token: string) =>
          Effect.promise(() =>
            server.handler(
              new Request('https://pricing.test/reads/current-pricing-alternatives', {
                body,
                headers: {
                  authorization: `Bearer ${token}`,
                  'content-type': 'application/json',
                  'x-correlation-id': correlationId,
                },
                method: 'POST',
              }),
              Context.empty(),
            ),
          );
        const unauthorized = yield* post('invalid');
        expect(unauthorized.status).toBe(401);
        expect(events).toEqual([]);
        const { trustedStorefrontId, ...withoutStorefront } = principal;
        assert(trustedStorefrontId !== undefined);
        const forbidden = yield* post(yield* sign('10000000-0000-4000-8000-000000000003', withoutStorefront));
        expect(forbidden.status).toBe(403);
        expect(harness.snapshot().evidenceWrites).toBe(1);
        expect(yield* Effect.promise(() => forbidden.text())).not.toMatch(/amount|prices|19\.99|24\.99/iu);
        expect(events).toEqual([]);
        const token = yield* sign('10000000-0000-4000-8000-000000000001');
        const success = yield* post(token);
        expect(success.status).toBe(200);
        expect(harness.snapshot().evidenceWrites).toBe(2);
        const common = {
          currencyCode: 'CZK',
          monetaryBoundary: 'PRE_TAX',
          nextApplicabilityBoundary: boundary,
          observedAt: unitPriceFixtureEffectiveAt,
        };
        expect(yield* Effect.promise(() => success.json())).toStrictEqual({
          kind: 'verified',
          prices: [
            { ...common, amount: '19.99', occurrenceId: 'A' },
            { ...common, amount: '24.99', occurrenceId: 'B' },
          ],
        });
        expect(events).toEqual(['verify:1', 'verify:2', 'evaluate:A', 'evaluate:B', 'confirm:A', 'confirm:B']);
        events.length = 0;
        const replay = yield* post(token);
        expect(replay.status).toBe(401);
        expect(yield* Effect.promise(() => replay.text())).not.toMatch(/amount|prices|19\.99|24\.99/iu);
        expect(events).toEqual([]);
        const denied = yield* post(yield* sign('10000000-0000-4000-8000-000000000002'));
        expect(denied.status).toBe(200);
        expect(yield* Effect.promise(() => denied.json())).toStrictEqual({ kind: 'unavailable' });
        expect(events).toEqual(['verify:3', 'verify:4']);
      }),
    ),
);
