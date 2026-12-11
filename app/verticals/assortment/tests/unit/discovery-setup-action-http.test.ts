import { ActionRuntime, GatewayAssertionRedemptionService } from '@app/core-runtime';
import type { ActionRuntimeService, GatewayAssertionRedemption } from '@app/core-runtime';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { RequestSchemaProblemLive } from '@app/shared-contracts/server/http-error-seam';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { ConfigProvider, Context, Effect, Layer, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { exportJWK, generateKeyPair } from 'jose';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { createApplicabilityBindingActionApiLive } from '../../api/create-applicability-binding-action-server.ts';
import { createRuleActionApiLive } from '../../api/create-rule-action-server.ts';
import { assortmentApi } from '../../shared/api.ts';
import {
  CreateApplicabilityBindingActionAuthenticationProblemSchema,
  CreateApplicabilityBindingActionInvalidProblemSchema,
} from '../../shared/apis/create-applicability-binding-action.ts';
import {
  CreateRuleActionAuthenticationProblemSchema,
  CreateRuleActionInvalidProblemSchema,
} from '../../shared/apis/create-rule-action.ts';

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
};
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
  runAction: () => Effect.die('Unauthenticated HTTP request reached Action runtime'),
};
const redemption: GatewayAssertionRedemption = {
  consume: () => Effect.die('Invalid assertion reached redemption'),
};
const services = Layer.mergeAll(
  Layer.succeed(ActionRuntime, actionRuntime),
  Layer.succeed(GatewayAssertionRedemptionService, redemption),
);
const api = HttpApi.make('AssortmentApi').add(
  assortmentApi.groups.createRuleAction,
  assortmentApi.groups.createApplicabilityBindingAction,
);
const mount = Effect.fn('DiscoverySetupActionHttp.mount')(function* mountDiscoverySetupActionHttp() {
  const { publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
  const publicJwk = { ...(yield* Effect.promise(() => exportJWK(publicKey))), alg: 'EdDSA', kid: 'discovery-setup' };
  const environment = {
    ONTOS_GATEWAY_ISSUER: 'https://shell.discovery-setup.test',
    ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
  };
  const handlers = Layer.mergeAll(createRuleActionApiLive, createApplicabilityBindingActionApiLive).pipe(
    Layer.provide(ActionPrincipalVerifierLive),
    Layer.provide(ActiveApplicationCompositionSourceLive),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(services),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
  );
  return yield* Effect.acquireRelease(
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
