import { shellGatewayContextContract } from '@app/shared-contracts';
import { CurrentStorefrontApplicationRequestSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type {
  CurrentStorefrontApplicationRequest,
  StorefrontChannel,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { NodeHttpServer } from '@effect/platform-node';
import { Context, DateTime, Effect, Layer, Schema } from 'effect';
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';

import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';

/*
 * STAND-IN owners, over loopback HTTP, for the two a Storefront context needs: Shell's delegated gateway credential and
 * Storefront Registry's Current read. Content's own admission, route and verifier are the production ones; neither
 * owner's decision is evidence of anything here.
 */

export interface Registration {
  /** The Registry's own identity of this registration; a new one is a new application under the same id. */
  readonly applicationId: string;
  readonly channels: readonly StorefrontChannel[];
  readonly lifecycle?: 'ACTIVE' | 'SUSPENDED';
  /** A moment the owner states its confirmation holds until. */
  readonly until?: string;
}

const REGISTRY_PATH = '/storefront-registry-api';
const SINCE = '2000-01-01T00:00:00.000Z';

const DelegationSchema = Schema.Struct({
  audience: Schema.String,
  compositionRevision: Schema.String,
  legalEntityScope: Schema.String,
});
export type Delegation = typeof DelegationSchema.Type;

const answerTo = (asked: CurrentStorefrontApplicationRequest, registration: Registration | undefined) => {
  const { effectiveAt, requestedChannel, storefrontAppId, tenantId } = asked;
  const identity = { effectiveAt, requestedChannel, storefrontAppId, tenantId };
  const ownerRevision = 'stand-in';
  if (registration === undefined) {
    return { ...identity, outcome: 'NOT_FOUND', reason: 'Not registered' };
  }
  const { applicationId, channels, lifecycle = 'ACTIVE', until } = registration;
  if (lifecycle !== 'ACTIVE') {
    return { ...identity, lifecycle, outcome: 'NOT_CURRENT', ownerRevision, reason: 'Not active' };
  }
  if (!channels.includes(requestedChannel)) {
    const refused = { allowedChannels: channels, outcome: 'CHANNEL_NOT_ALLOWED', ownerRevision };
    return { ...identity, ...refused, reason: 'Channel not allowed' };
  }
  const current = {
    ...identity,
    allowedChannels: channels,
    allowedOrigins: [],
    effectiveInterval: { effectiveFrom: SINCE },
    lifecycle,
    observedAt: SINCE,
    outcome: 'CURRENT',
    ownerRevision,
    storefrontApplicationId: applicationId,
  };
  return until === undefined ? current : { ...current, nextApplicabilityBoundary: until };
};

/**
 * This test process as Content's host: Content's delegated client reads only its own module credential from the slot
 * the host claimed for it, never from the environment.
 */
const contentModuleCredential = holdTestModuleCredentials({ content: 'stand-in-module-key' });

/** Starts both stand-ins; `settings` points a Content assembly at them. */
export const storefrontOwners = Effect.fnUntraced(function* storefrontOwners() {
  yield* contentModuleCredential;
  const server = Context.get(yield* Layer.build(NodeHttpServer.layerTest), HttpServer.HttpServer);
  const registrations = new Map<string, Registration>();
  const asked: CurrentStorefrontApplicationRequest[] = [];
  const delegations: Delegation[] = [];
  let outage: 'DOWN' | 'REFUSED' | undefined;

  const delegate = Effect.fnUntraced(function* delegate(request: HttpServerRequest.HttpServerRequest) {
    const delegation = yield* Schema.decodeUnknownEffect(DelegationSchema)(yield* request.json);
    delegations.push(delegation);
    const expiresAt = Math.floor((yield* DateTime.nowAsDate).getTime() / 1000) + 30;
    return HttpServerResponse.jsonUnsafe({
      apiBaseUrl: REGISTRY_PATH,
      compositionRevision: delegation.compositionRevision,
      expiresAt,
      token: 'stand-in-delegated-credential',
    });
  });

  const current = Effect.fnUntraced(function* current(request: HttpServerRequest.HttpServerRequest) {
    const question = yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationRequestSchema)(yield* request.json);
    asked.push(question);
    if (outage !== undefined) {
      const status = outage === 'DOWN' ? 503 : 403;
      return HttpServerResponse.jsonUnsafe(
        { detail: 'Stand-in refusal', status, title: 'Stand-in refusal', type: 'about:blank' },
        { contentType: 'application/problem+json', status },
      );
    }
    const key = `${question.tenantId}/${question.storefrontAppId}`;
    return HttpServerResponse.jsonUnsafe(answerTo(question, registrations.get(key)));
  });

  yield* server.serve(
    HttpServerRequest.HttpServerRequest.use((request) => {
      if (request.url === shellGatewayContextContract.issueDelegatedGatewayContextPath) {
        return delegate(request);
      }
      if (request.url === `${REGISTRY_PATH}/reads/current-storefront-application`) {
        return current(request);
      }
      return Effect.succeed(HttpServerResponse.empty({ status: 404 }));
    }),
  );
  if (!NetAddress.isInetAddress(server.address)) {
    return yield* Effect.die('The stand-in owners must bind one loopback TCP server');
  }
  return {
    asked,
    delegations,
    /** Registers or replaces one Storefront application of a Tenant, as its owner's lifecycle would. */
    register: (tenantId: string, storefrontAppId: string, registration: Registration) =>
      Effect.sync(() => {
        registrations.set(`${tenantId}/${storefrontAppId}`, registration);
      }),
    /** Makes Registry unreachable, refusing, or answering again. */
    registryOutage: (kind: 'DOWN' | 'REFUSED' | undefined) =>
      Effect.sync(() => {
        outage = kind;
      }),
    settings: {
      ONTOS_SHELL_GATEWAY_BASE_URL: `http://127.0.0.1:${server.address.port}${shellGatewayContextContract.apiPrefix}`,
    },
  };
});
