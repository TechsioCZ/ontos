import { randomUUID } from 'node:crypto';

import { ActionRuntime, GatewayAssertionRedemptionService } from '@app/core-runtime';
import type { ActionRuntimeService, GatewayAssertionRedemption } from '@app/core-runtime';
import { ActiveApplicationCompositionSnapshotSchema } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSource } from '@app/core-runtime/testing/application-composition-source';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Context, Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { createApplicabilityBindingActionApiLive } from '../../api/create-applicability-binding-action-server.ts';
import { createRuleActionApiLive } from '../../api/create-rule-action-server.ts';
import { createRuleRevisionActionApiLive } from '../../api/create-rule-revision-action-server.ts';
import { replaceApplicabilityBindingActionApiLive } from '../../api/replace-applicability-binding-action-server.ts';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateApplicabilityBindingResultSchema,
} from '../../shared/actions/create-applicability-binding.ts';
import {
  CreateRuleRevisionPayloadSchema,
  CreateRuleRevisionResultSchema,
} from '../../shared/actions/create-rule-revision.ts';
import { CreateRulePayloadSchema, CreateRuleResultSchema } from '../../shared/actions/create-rule.ts';
import {
  ReplaceApplicabilityBindingPayloadSchema,
  ReplaceApplicabilityBindingResultSchema,
} from '../../shared/actions/replace-applicability-binding.ts';
import { assortmentApi } from '../../shared/api.ts';
import {
  CreateApplicabilityBindingActionAuthenticationProblemSchema,
  CreateApplicabilityBindingActionInvalidProblemSchema,
} from '../../shared/apis/create-applicability-binding-action.ts';
import {
  CreateRuleActionAuthenticationProblemSchema,
  CreateRuleActionInvalidProblemSchema,
} from '../../shared/apis/create-rule-action.ts';
import { ASSORTMENT_CANONICAL_REFERENCES as refs } from '../../shared/domain/canonical-references.ts';
import { assortmentMeaningFingerprint } from '../../shared/domain/policy-fingerprint.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { executeCreateApplicabilityBindingWithAuthorization } from '../../src/api/create-applicability-binding-action-client.ts';
import { executeCreateRuleWithAuthorization } from '../../src/api/create-rule-action-client.ts';
import { executeCreateRuleRevisionWithAuthorization } from '../../src/api/create-rule-revision-action-client.ts';
import { executeReplaceApplicabilityBindingWithAuthorization } from '../../src/api/replace-applicability-binding-action-client.ts';
import { bindingRef, stableRuleRef, ruleRevisionRef } from '../../src/services/policy-administration.service.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const resourceId = '22222222-2222-4222-8222-222222222222';
const reason = 'Native Storefront Search acceptance fixture';
const createRule = {
  effect: 'ALLOW',
  provenanceRef: reason,
  purpose: 'VISIBILITY',
  reason,
  selector: {
    kind: 'PRODUCT',
    productRef: { moduleId: 'commerce.catalog', resourceId, resourceType: 'commerce.catalog.product', tenantId },
  },
  stableCode: 'search-allow',
} as const;
const createBinding = {
  audience: { kind: 'SHARED' },
  commercialScope: {
    channelRef: { moduleId: 'commerce.channel', resourceId: 'B2C', resourceType: 'commerce.channel.channel', tenantId },
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId,
      resourceType: 'core.identity.legal-entity',
      tenantId,
    },
  },
  effectiveFrom: '2020-01-01T00:00:00.000Z',
  provenanceRef: reason,
  reason,
  ruleRevisionRef: {
    ownerModuleId: 'commerce.assortment',
    revision: '1',
    sourceRef: {
      moduleId: 'commerce.assortment',
      resourceId,
      resourceType: 'commerce.assortment.rule-revision',
      tenantId,
    },
  },
};

const actionRuntime: ActionRuntimeService = {
  resolveActionCommit: () => Effect.die('Unauthenticated HTTP request reached Action runtime'),
  resolveActionExecution: () => Effect.die('Unauthenticated HTTP request reached Action runtime'),
  runAction: () => Effect.die('Unauthenticated HTTP request reached Action runtime'),
};
const redemption: GatewayAssertionRedemption = {
  consume: () => Effect.die('Invalid assertion reached redemption'),
};
const api = HttpApi.make('AssortmentApi').add(
  assortmentApi.groups.createRuleAction,
  assortmentApi.groups.createRuleRevisionAction,
  assortmentApi.groups.replaceApplicabilityBindingAction,
  assortmentApi.groups.createApplicabilityBindingAction,
);
const mount = Effect.fn('DiscoverySetupActionHttp.mount')(function* mountDiscoverySetupActionHttp(
  runtimeService: ActionRuntimeService = actionRuntime,
  redemptionService: GatewayAssertionRedemption = redemption,
) {
  const services = Layer.mergeAll(
    Layer.succeed(ActionRuntime, runtimeService),
    Layer.succeed(GatewayAssertionRedemptionService, redemptionService),
  );
  const snapshot = yield* makeApplicationCompositionSnapshotFixture(['assortment'], ultramodernApiMarker.buildMarker);
  const document = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    snapshot,
  );
  const compositionRevision = snapshot.composition.revision;
  const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
  const publicJwk = {
    ...(yield* Effect.promise(() => exportJWK(publicKey))),
    alg: 'EdDSA',
    kid: 'discovery-setup',
    use: 'sig',
  };
  const environment = {
    ONTOS_GATEWAY_ISSUER: 'https://shell.discovery-setup.test',
    ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
  };
  const handlers = Layer.mergeAll(
    createRuleActionApiLive,
    createApplicabilityBindingActionApiLive,
    createRuleRevisionActionApiLive,
    replaceApplicabilityBindingActionApiLive,
  ).pipe(
    Layer.provide(ActionPrincipalVerifierLive),
    Layer.provide(Layer.succeed(ActiveApplicationCompositionSource, { load: Effect.succeed(document) })),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(services),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
  );
  const mounted = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(api).pipe(
          Layer.provide(handlers),
          Layer.provideMerge(RequestSchemaProblemLive),
          Layer.provideMerge(services),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    (runtime) => Effect.promise(() => runtime.dispose()).pipe(Effect.orDie),
  );
  const principalId = randomUUID();
  const invocation = Effect.fnUntraced(function* authorize(legalEntityId?: string) {
    const token = yield* Effect.promise(() =>
      new SignJWT({
        compositionRevision,
        principal: {
          authBindingId: tenantId,
          authContextRef: 'better-auth-session:discovery',
          authMethod: 'session',
          legalEntityId,
          principalId,
          tenantId,
        },
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: 1,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid: publicJwk.kid, typ: 'JWT' })
        .setIssuer(environment.ONTOS_GATEWAY_ISSUER)
        .setAudience('assortment')
        .setSubject(principalId)
        .setIssuedAt()
        .setExpirationTime(`${GATEWAY_ASSERTION_TTL_SECONDS}s`)
        .setJti(randomUUID())
        .sign(privateKey),
    );
    return [
      `Bearer ${token}`,
      randomUUID(),
      { baseUrl: 'https://assortment.discovery-setup.test', compositionRevision, idempotencyKey: randomUUID() },
    ] as const;
  });
  return { handler: mounted.handler, invocation };
});

const requestContext = Context.makeUnsafe<unknown>(new Map());
const request = (action: string, payload: Schema.Json, idempotencyKey: string) =>
  new Request(`https://assortment.discovery-setup.test/assortment/actions/${action}`, {
    body: JSON.stringify(payload),
    headers: {
      authorization: 'Basic invalid-authorization',
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
      'x-correlation-id': resourceId,
      'x-ontos-composition-revision': 'discovery-setup-1',
    },
    method: 'POST',
  });

it.effect('discovery setup Actions accept ordinary metadata, preserve validation and deny invalid assertions', () =>
  Effect.gen(function* verifyDiscoverySetupTransport() {
    const runtime = yield* mount();
    const cases = [
      {
        action: 'create-rule',
        authentication: CreateRuleActionAuthenticationProblemSchema,
        invalid: CreateRuleActionInvalidProblemSchema,
        payload: createRule,
      },
      {
        action: 'create-applicability-binding',
        authentication: CreateApplicabilityBindingActionAuthenticationProblemSchema,
        invalid: CreateApplicabilityBindingActionInvalidProblemSchema,
        payload: createBinding,
      },
    ];
    for (const { action, authentication, invalid, payload } of cases) {
      const denied = yield* Effect.promise(() => runtime.handler(request(action, payload, resourceId), requestContext));
      expect(denied.status, action).toBe(401);
      expect(Schema.is(authentication)(yield* Effect.promise(() => denied.json()))).toBe(true);
      const malformed = yield* Effect.promise(() =>
        runtime.handler(request(action, payload, 'a'.repeat(201)), requestContext),
      );
      expect(malformed.status, action).toBe(400);
      expect(Schema.is(invalid)(yield* Effect.promise(() => malformed.json()))).toBe(true);
    }
  }),
);

it.live('revises the committed ALLOW rule to DENY and replaces its binding through authorized HTTP', () =>
  Effect.gen(function* revoke() {
    const marketId = randomUUID();
    const legalEntityId = randomUUID();
    const storefrontResourceId = randomUUID();
    const commercialScope = {
      ...createBinding.commercialScope,
      commerceMarketRef: { ...refs.market, resourceId: marketId, tenantId },
      sellingLegalEntityRef: { ...createBinding.commercialScope.sellingLegalEntityRef, resourceId: legalEntityId },
      storefrontRef: { ...refs.storefront, resourceId: storefrontResourceId, tenantId },
    };
    const metadata = {
      provenanceRef: `fixture:guest-czech-mug:1:${marketId}`,
      reason: 'D24 Guest Czech Mug discovery',
    };
    const initialRuleRevisionRef = ruleRevisionRef(tenantId, randomUUID(), 1);
    const applicabilityBindingRef = bindingRef(tenantId, randomUUID());
    const receipts = [
      { created: true, initialRuleRevisionRef, stableRuleRef: stableRuleRef(tenantId, randomUUID()) },
      { applicabilityBindingRef, created: true },
      { created: true, revisionNumber: 2, ruleRevisionRef: ruleRevisionRef(tenantId, randomUUID(), 2) },
      {
        createdBindingRef: bindingRef(tenantId, randomUUID()),
        endedBindingRef: applicabilityBindingRef,
        replaced: true,
      },
    ];
    const payloads: unknown[] = [];
    const { handler, invocation } = yield* mount(
      {
        ...actionRuntime,
        runAction: ({ payload, registration }) => {
          payloads.push(
            Schema.decodeUnknownSync(registration.descriptor.payloadSchema, { onExcessProperty: 'error' })(payload),
          );
          return Effect.succeed(receipts.shift());
        },
      },
      { consume: () => Effect.void },
    );
    const through: typeof fetch = (input, init) => handler(new Request(input, init), requestContext);
    yield* Effect.gen(function* roundTrip() {
      const rulePayload = yield* Schema.decodeEffect(CreateRulePayloadSchema)({
        ...createRule,
        ...metadata,
        stableCode: `d24-${marketId}-${resourceId}`,
      });
      const rule = yield* executeCreateRuleWithAuthorization(rulePayload, ...(yield* invocation())).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(CreateRuleResultSchema)),
      );
      const { effectiveFrom } = createBinding;
      const bindingPayload = yield* Schema.decodeEffect(CreateApplicabilityBindingPayloadSchema)({
        ...metadata,
        audience: { kind: 'SHARED' },
        commercialScope,
        effectiveFrom,
        ruleRevisionRef: rule.initialRuleRevisionRef,
      });
      const binding = yield* executeCreateApplicabilityBindingWithAuthorization(
        bindingPayload,
        ...(yield* invocation(legalEntityId)),
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(CreateApplicabilityBindingResultSchema)));
      const revisionPayload = yield* Schema.decodeEffect(CreateRuleRevisionPayloadSchema)({
        ...metadata,
        effect: 'DENY',
        expectedLatestRevision: 1,
        purpose: 'VISIBILITY',
        selector: createRule.selector,
        stableRuleRef: rule.stableRuleRef,
      });
      const revision = yield* executeCreateRuleRevisionWithAuthorization(
        revisionPayload,
        ...(yield* invocation()),
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(CreateRuleRevisionResultSchema)));
      expect(revision.revisionNumber).toBe(2);
      const effectiveAt = '2020-01-02T00:00:00.000Z';
      const replacementPayload = yield* Schema.decodeEffect(ReplaceApplicabilityBindingPayloadSchema)({
        ...metadata,
        effectiveAt,
        existingBindingRef: binding.applicabilityBindingRef,
        expectedExistingBasisFingerprint: assortmentMeaningFingerprint({
          bindingKind: 'SHARED',
          channelResourceId: 'B2C',
          customerGroupResourceId: null,
          effectiveFrom,
          marketResourceId: marketId,
          ruleRevisionId: rule.initialRuleRevisionRef.sourceRef.resourceId,
          storefrontResourceId,
          subjectKind: null,
          subjectResourceId: null,
        }),
        proposedAudience: { kind: 'SHARED' },
        proposedCommercialScope: commercialScope,
        proposedEffectiveFrom: effectiveAt,
        proposedRuleRevisionRef: revision.ruleRevisionRef,
      });
      const replacement = yield* executeReplaceApplicabilityBindingWithAuthorization(
        replacementPayload,
        ...(yield* invocation(legalEntityId)),
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ReplaceApplicabilityBindingResultSchema)));
      expect(replacement.endedBindingRef).toEqual(binding.applicabilityBindingRef);
      expect(replacement.createdBindingRef).not.toEqual(binding.applicabilityBindingRef);
      expect(payloads).toEqual([rulePayload, bindingPayload, revisionPayload, replacementPayload]);
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, through));
  }),
);
