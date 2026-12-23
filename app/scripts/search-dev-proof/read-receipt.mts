import { Clock, Effect, Option } from 'effect';
import { classifyAnswer, noResultsWord, Outcome } from './outcomes.mts';
import { HttpClient } from 'effect/http';
import type { StorefrontClient } from './config.mts';
import type { PinnedConfig } from './storefront.mts';
import { exchange } from './http.mts';
import { edgeRequest, issueBearer } from './storefront.mts';
import { check, record } from './report.mts';
import { STOREFRONT_LOCALE } from './seed.mts';

const PHASE = 'query-retention';
export const RECEIPT_STEP = 'Demo owner capabilities and edge-verified Guest listing on the same storefront';

/** Only the live, scoped owner response and a complete nonblank listing answer earn a receipt. */
export const captureReadReceipt = <E, R>(
  capabilities: Effect.Effect<
    { readonly scope: { readonly storefrontAppId: string; readonly tenantId: string } },
    E,
    R
  >,
  config: PinnedConfig,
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
    // Check the release and the complete client scope before sending the same bearer to the edge for authentication.
    const bearer = yield* Effect.option(issueBearer(config, client));
    if (Option.isNone(bearer)) {
      yield* record(check(PHASE, RECEIPT_STEP, 'BLOCKED', { expected: 'Shell Storefront Client token' }));
      return;
    }
    const answer = yield* exchange(
      yield* HttpClient.HttpClient,
      edgeRequest(config, 'listing', bearer.value, {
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
    yield* record(
      check(PHASE, RECEIPT_STEP, 'PASS', {
        fields: { questionAt, runId, staffFrom, staffUntil, tenant: 'ontos-demo' },
        httpStatus: 200,
      }),
    );
  });
