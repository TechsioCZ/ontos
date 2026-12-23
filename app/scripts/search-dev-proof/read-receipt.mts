import { Clock, Effect, Option, Redacted, Schema } from 'effect';
import { classifyAnswer, noResultsWord, Outcome } from './outcomes.mts';
import { HttpClient } from 'effect/http';
import {
  STOREFRONT_ACCESS_TOKEN_USE,
  STOREFRONT_API_AUDIENCE,
} from '../../packages/shared-contracts/src/gateway-context.ts';
import { StorefrontClientFileSchema, ProofTenantIdSchema } from './config.mts';
import type { DevProofConfig, StorefrontClient } from './config.mts';
import { exchange } from './http.mts';
import { edgeRequest, issueToken } from './storefront.mts';
import { check, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';

const PHASE = 'query-retention';
export const RECEIPT_STEP = 'Demo owner capabilities and edge-verified Guest listing on the same storefront';

// Shell derives these claims from Registry. Decoding is not verification: only the edge's
// successful listing with this exact bearer authenticates them. Never report the bearer.
const decodeScope = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      aud: Schema.Literal(STOREFRONT_API_AUDIENCE),
      principal: Schema.Struct({
        legalEntityId: StorefrontClientFileSchema.fields.sellingLegalEntityId,
        principalId: StorefrontClientFileSchema.fields.clientId,
        tenantId: ProofTenantIdSchema,
        trustedStorefrontId: StorefrontClientFileSchema.fields.storefrontAppId,
        trustedStorefrontResourceId: StorefrontClientFileSchema.fields.storefrontApplicationId,
      }),
      tokenUse: Schema.Literal(STOREFRONT_ACCESS_TOKEN_USE),
    }),
  ),
);

/** Only the live, scoped owner response and a complete nonblank listing answer earn a receipt. */
export const captureReadReceipt = <E, R>(
  capabilities: Effect.Effect<
    { readonly scope: { readonly storefrontAppId: string; readonly tenantId: string } },
    E,
    R
  >,
  config: DevProofConfig,
  client: StorefrontClient,
  runId: string,
  token: string,
) =>
  Effect.gen(function* capture() {
    const demo = config.demoTenant;
    const staffFrom = yield* Clock.currentTimeMillis;
    const result = yield* Effect.option(capabilities);
    const staffUntil = yield* Clock.currentTimeMillis;
    if (
      Option.isNone(result) ||
      result.value.scope.tenantId !== demo.tenantId ||
      result.value.scope.storefrontAppId !== client.storefrontAppId ||
      client.sellingLegalEntityId !== demo.legalEntityId
    ) {
      yield* record(check(PHASE, RECEIPT_STEP, 'BLOCKED', { expected: 'Demo storefront capabilities' }));
      return;
    }
    const issued = yield* issueToken(config, client);
    if (Option.isNone(issued.token)) {
      yield* record(check(PHASE, RECEIPT_STEP, 'BLOCKED', { expected: 'Shell Storefront Client token' }));
      return;
    }
    const bearer = issued.token.value.access_token;
    const answer = yield* exchange(
      yield* HttpClient.HttpClient,
      edgeRequest(config, 'listing', Redacted.make(bearer), {
        limit: 24,
        locale: STOREFRONT_LOCALE,
        query: noResultsWord(token),
      }),
    );
    const questionAt = yield* Clock.currentTimeMillis;
    const { outcome } = classifyAnswer('listing', answer);
    if (outcome !== Outcome.Results && outcome !== Outcome.NoResults) {
      yield* record(check(PHASE, RECEIPT_STEP, 'BLOCKED', { expected: 'complete Guest listing answer' }));
      return;
    }
    const parts = bearer.split('.');
    const scope =
      parts.length === 3 && parts[1] !== undefined && parts.every(Boolean)
        ? decodeScope(Buffer.from(parts[1], 'base64url').toString('utf-8'))
        : Option.none();
    if (
      Option.isNone(scope) ||
      scope.value.principal.tenantId !== demo.tenantId ||
      scope.value.principal.legalEntityId !== demo.legalEntityId ||
      scope.value.principal.principalId !== client.clientId ||
      scope.value.principal.trustedStorefrontId !== client.storefrontAppId ||
      scope.value.principal.trustedStorefrontResourceId !== client.storefrontApplicationId
    ) {
      yield* record(
        check(PHASE, RECEIPT_STEP, 'BLOCKED', { expected: 'edge-accepted Shell token bound to the Demo storefront' }),
      );
      return;
    }
    yield* record(
      check(PHASE, RECEIPT_STEP, 'PASS', {
        fields: { questionAt, runId, staffFrom, staffUntil, tenant: 'ontos-demo' },
        httpStatus: 200,
      }),
    );
  });
