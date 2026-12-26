#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, DateTime, Effect, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import {
  CreateApplicabilityBindingPayloadSchema,
  CreateApplicabilityBindingResultSchema,
  CreateRulePayloadSchema,
  CreateRuleResultSchema,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import type {
  CreateApplicabilityBindingPayload,
  CreateRulePayload,
} from '../../verticals/assortment/shared/actions/policy-administration.ts';
import { StorefrontDefaultsRequestSchema } from '../../verticals/assortment/shared/apis/storefront-defaults.ts';
import type {
  StorefrontDefaultsRequest,
  StorefrontDefaultsResponse,
} from '../../verticals/assortment/shared/apis/storefront-defaults.ts';
import { ASSORTMENT_CANONICAL_REFERENCES } from '../../verticals/assortment/shared/domain/canonical-references.ts';
import { executeCreateApplicabilityBindingWithAuthorization } from '../../verticals/assortment/src/api/create-applicability-binding-action-client.ts';
import { executeCreateRuleWithAuthorization } from '../../verticals/assortment/src/api/create-rule-action-client.ts';
import { executeStorefrontDefaultsWithAuthorization } from '../../verticals/assortment/src/api/storefront-defaults-client.ts';
import { operatorSession, SetupFailure } from './operator.mts';
import type { OperatorSession } from './operator.mts';
import { resolveStorefrontApplicationId } from './storefront.mts';

type Target = Omit<typeof StorefrontDefaultsRequestSchema.Encoded, 'purpose' | 'stableCode'>;
export interface PolicyOwner {
  readonly bind: (binding: CreateApplicabilityBindingPayload, key: string) => Effect.Effect<void, SetupFailure>;
  readonly create: (rule: CreateRulePayload, key: string) => Effect.Effect<void, SetupFailure>;
  readonly inspect: (input: StorefrontDefaultsRequest) => Effect.Effect<StorefrontDefaultsResponse, SetupFailure>;
}
const failure = (reason: string) => new SetupFailure({ reason });
const ownerFor = (issue: OperatorSession): PolicyOwner => ({
  bind: (payload, idempotencyKey) =>
    issue('assortment').pipe(
      Effect.flatMap(({ authorization, correlation, options }) =>
        executeCreateApplicabilityBindingWithAuthorization(payload, authorization, correlation, {
          ...options,
          idempotencyKey,
        }).pipe(
          Effect.mapError(() =>
            failure('Assortment Binding refused or unavailable; check Market, Registry and seller grants'),
          ),
          Effect.flatMap((result) =>
            Schema.is(CreateApplicabilityBindingResultSchema)(result)
              ? Effect.void
              : Effect.fail(failure('Binding not committed; check pending approvals')),
          ),
        ),
      ),
    ),
  create: (payload, idempotencyKey) =>
    issue('assortment', 'tenant').pipe(
      Effect.flatMap(({ authorization, correlation, options }) =>
        executeCreateRuleWithAuthorization(payload, authorization, correlation, { ...options, idempotencyKey }).pipe(
          Effect.mapError(() => failure('Assortment Rule refused or unavailable; check Tenant run permission')),
          Effect.flatMap((result) =>
            Schema.is(CreateRuleResultSchema)(result)
              ? Effect.void
              : Effect.fail(failure('Rule not committed; check pending approvals')),
          ),
        ),
      ),
    ),
  inspect: (input) =>
    issue('assortment').pipe(
      Effect.flatMap(({ authorization, correlation, options }) =>
        executeStorefrontDefaultsWithAuthorization(input, authorization, correlation, options).pipe(
          Effect.mapError(() => failure('Cannot inspect Assortment defaults; check seller and read permission')),
        ),
      ),
    ),
});
const sameRequest = Schema.toEquivalence(StorefrontDefaultsRequestSchema);
const inspect = Effect.fn('AssortmentSetup.inspect')(function* inspect(
  owner: PolicyOwner,
  request: StorefrontDefaultsRequest,
) {
  const answer = yield* owner.inspect(request);
  if (!sameRequest(request, answer.request)) {
    return yield* failure('Assortment returned another scope');
  }
  return answer.policy;
});
const invalid = () => failure('Invalid B2C scope or Assortment reference');
const writeDefault = Effect.fn('AssortmentSetup.write')(function* write(
  owner: PolicyOwner,
  request: StorefrontDefaultsRequest,
) {
  const { marketId, purpose, sellerId, stableCode, storefrontApplicationId, tenantId } = request;
  const attribution = {
    provenanceRef: `storefront-default:${stableCode}`,
    reason: `Set the shop’s B2C ${purpose} default for current and future Products`,
  };
  let policy = yield* inspect(owner, request);
  if (policy.state === 'MISSING') {
    const rule = yield* Schema.decodeUnknownEffect(CreateRulePayloadSchema)({
      ...attribution,
      effect: 'ALLOW',
      purpose,
      selector: { kind: 'ALL' },
      stableCode,
    }).pipe(Effect.mapError(invalid));
    yield* owner.create(rule, `rule-${stableCode}`);
    // The local read also recovers the revision of an earlier run interrupted between these two Actions.
    policy = yield* inspect(owner, request);
  }
  if (policy.state === 'CURRENT') {
    return yield* Effect.void;
  }
  if (
    policy.state !== 'UNBOUND' ||
    policy.ruleRevisionRef.sourceRef.tenantId !== tenantId ||
    policy.ruleRevisionRef.revision !== '1'
  ) {
    return yield* failure(`Cannot safely bind ${purpose}; review the named rule and competing defaults`);
  }
  const refs = ASSORTMENT_CANONICAL_REFERENCES;
  const binding = yield* Schema.decodeUnknownEffect(CreateApplicabilityBindingPayloadSchema)({
    ...attribution,
    audience: { kind: 'SHARED' },
    commercialScope: {
      channelRef: { ...refs.channel, resourceId: 'B2C', tenantId },
      commerceMarketRef: { ...refs.market, resourceId: marketId, tenantId },
      sellingLegalEntityRef: {
        moduleId: 'core.identity',
        resourceId: sellerId,
        resourceType: 'core.identity.legal-entity',
        tenantId,
      },
      storefrontRef: { ...refs.storefront, resourceId: storefrontApplicationId, tenantId },
    },
    effectiveFrom: DateTime.formatIso(yield* DateTime.now),
    ruleRevisionRef: policy.ruleRevisionRef,
  }).pipe(Effect.mapError(invalid));
  return yield* owner.bind(binding, `binding-${stableCode}`);
});

/** Inspect both before writing either. Publish visibility last. Neither default changes an existing Product exception. */
export const setupDefaults = Effect.fn('AssortmentSetup.run')(function* run(
  target: Target,
  owner: PolicyOwner,
  apply: boolean,
) {
  const digest = createHash('sha256')
    .update([target.tenantId, target.sellerId, target.marketId, target.storefrontApplicationId].join(':'))
    .digest('hex');
  const requests = yield* Effect.forEach(
    ['PURCHASE', 'VISIBILITY'] as const,
    (purpose) =>
      Schema.decodeUnknownEffect(StorefrontDefaultsRequestSchema)({
        ...target,
        purpose,
        stableCode: `b2c-${purpose.toLowerCase()}-${digest}`,
      }).pipe(Effect.mapError(invalid)),
    { concurrency: 1 },
  );
  const scan = Effect.forEach(
    requests,
    (request) => inspect(owner, request).pipe(Effect.map(({ state }) => ({ request, state }))),
    { concurrency: 1 },
  );
  const before = yield* scan;
  if (!apply) {
    return before;
  }
  if (before.some(({ state }) => state === 'BLOCKED')) {
    return yield* failure('Existing, withdrawn or scheduled default requires review; no changes made');
  }
  for (const { request, state } of before) {
    if (state !== 'CURRENT') {
      yield* writeDefault(owner, request);
    }
  }
  const after = yield* scan;
  if (after.some(({ state }) => state !== 'CURRENT')) {
    return yield* failure('Both defaults could not be verified; inspect a fresh dry run');
  }
  return after;
});

const cli = Command.make(
  'assortment-setup',
  {
    apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)),
    marketId: Flag.String('market-id'),
    sellerId: Flag.String('seller-id'),
    shellOrigin: Flag.String('shell-origin'),
    storefrontAppId: Flag.String('storefront-app-id'),
    tenantId: Flag.String('tenant-id'),
  },
  (args) =>
    Effect.gen(function* setup() {
      const session = yield* operatorSession(args);
      const storefrontApplicationId = yield* resolveStorefrontApplicationId(args, session);
      const { marketId, sellerId, storefrontAppId, tenantId } = args;
      yield* Console.log({
        audience: 'SHARED',
        channel: 'B2C',
        effect: 'ALLOW',
        marketId,
        mode: args.apply ? 'apply' : 'dry-run',
        selector: 'ALL',
        sellerId,
        storefrontAppId,
        storefrontApplicationId,
        tenantId,
      });
      const results = yield* setupDefaults(
        { marketId, sellerId, storefrontApplicationId, tenantId },
        ownerFor(session),
        args.apply,
      );
      for (const {
        request: { purpose, stableCode },
        state,
      } of results) {
        yield* Console.log({ purpose, stableCode, state });
      }
      if (results.some(({ state }) => state === 'BLOCKED')) {
        return yield* failure('Existing, withdrawn or scheduled default requires review');
      }
      return yield* Effect.void;
    }).pipe(Effect.tapError(({ reason }) => Console.error(reason))),
).pipe(
  Command.withDescription(`Inspect this seller’s SHARED B2C defaults. Dry run unless --apply. Requires one ACTIVE Registry app linked to the Market. Use the external app id; the UUID is resolved at runtime.
--apply allows PURCHASE then VISIBILITY for ALL current and future Products in this shop. Before applying, withdraw or explicitly DENY any ACTIVE Products that must stay hidden.
ONTOS_OPERATOR_API_KEY seller reads: commerce.storefront-registry.storefront-application.list, commerce.market-catalog.market-catalog.read, commerce.assortment.storefront-defaults.read.
--apply also needs tenant run commerce.assortment.rule.create, seller run commerce.assortment.applicability-binding.create and field_write commerce.assortment.applicability-binding.customer-subject and commerce.assortment.applicability-binding.policy-detail.`),
);
if (import.meta.main) {
  NodeRuntime.runMain(
    Command.run(cli, { version: '1.0.0' }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          FetchHttpClient.layer,
          Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
        ),
      ),
    ),
  );
}
