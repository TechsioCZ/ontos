#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Exit, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import {
  CurrentAvailabilityRequestSchema,
  CurrentAvailabilityResponseSchema,
} from '../../packages/availability-contracts/src/apis/current-availability.ts';
import { availabilityMaterialOwners } from '../../verticals/availability/shared/domain/availability-currentness.ts';
import { resetChildEnvironment, resetEnvironment } from '../siampark/reset-configuration.mts';
import { akrosDemoLegalEntityId, demoId, demoTenantId } from './fixture-ids.mts';
import { localCommerceProducts } from './local-commerce-catalog-fixtures.mts';
import { validateLocalFixtureTarget } from './local-demo-fixtures.mts';
import { connectSeedClient, DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

const source = 'local-commerce-catalog-v1';
const catalogModule = 'commerce.catalog';
const sameSelection = Schema.toEquivalence(CurrentAvailabilityRequestSchema.fields.selection);
const sameQuantity = Schema.toEquivalence(CurrentAvailabilityRequestSchema.fields.quantity);
const readPath = '/reads/current-availability';
const scope = {
  channelId: 'B2C',
  legalEntityId: akrosDemoLegalEntityId,
  marketId: demoId(source, 'market-cz'),
  tenantId: demoTenantId,
};
export const AvailabilityProofInputSchema = Schema.Struct({
  contextRef: CurrentAvailabilityResponseSchema.fields.currentDecision.fields.purchasingContext.fields.contextRef,
  contextResolutionRef: CurrentAvailabilityRequestSchema.fields.contextResolutionRef,
  contextRevision:
    CurrentAvailabilityResponseSchema.fields.currentDecision.fields.purchasingContext.fields.contextRevision,
  productId: CurrentAvailabilityRequestSchema.fields.selection.fields.productRef.fields.resourceId,
});
type ProofInput = typeof AvailabilityProofInputSchema.Type;

export const readLocalCommerceAvailability = (client: Pick<SeedClient, 'call'>, input: ProofInput) =>
  Effect.gen(function* readAvailability() {
    const [sample] = localCommerceProducts;
    if (sample === undefined) {
      return yield* new DemoSeedError({ reason: 'No local Catalog product was defined.' });
    }
    const selection = {
      productRef: {
        moduleId: catalogModule,
        resourceId: input.productId,
        resourceType: 'commerce.catalog.product',
        tenantId: demoTenantId,
      },
      variantRef: {
        moduleId: catalogModule,
        resourceId: demoId(source, `variant:${sample.sku}`),
        resourceType: 'commerce.catalog.variant',
        tenantId: demoTenantId,
      },
    };
    const request = yield* Schema.decodeUnknownEffect(CurrentAvailabilityRequestSchema)({
      contextResolutionRef: input.contextResolutionRef,
      quantity: {
        amount: '1',
        unitRef: {
          moduleId: catalogModule,
          resourceId: demoId(source, 'unit-piece'),
          resourceType: 'commerce.catalog.product-unit',
          tenantId: demoTenantId,
        },
      },
      representedInBundle: false,
      requestedUse: 'INFORMATIONAL',
      selection,
    });
    const response = yield* client
      .call('availability', readPath, CurrentAvailabilityRequestSchema, request, CurrentAvailabilityResponseSchema)
      .pipe(
        Effect.mapError((error) =>
          Schema.is(DemoSeedError)(error) && error.reason.includes(`${readPath}: HTTP 404`)
            ? new DemoSeedError({
                reason:
                  'Availability returned 404. Check business-route publication (#874) and whether the buyer context is visible.',
              })
            : error,
        ),
      );
    const decision = response.currentDecision;
    const context = decision.purchasingContext;
    if (
      response.bundleDisposition !== 'NOT_REPRESENTED' ||
      response.originalDecision !== undefined ||
      decision.authority !== 'INFORMATIONAL_ONLY' ||
      decision.currentness !== 'OWNER_VERIFIED_CURRENT' ||
      decision.outcome !== 'AVAILABLE' ||
      decision.useBoundary.kind !== request.requestedUse ||
      !sameSelection(decision.selection, request.selection) ||
      !sameQuantity(decision.quantity, request.quantity) ||
      context.contextRef !== input.contextRef ||
      context.contextRevision !== input.contextRevision ||
      context.scope.channelId !== scope.channelId ||
      context.scope.legalEntityId !== scope.legalEntityId ||
      context.scope.marketId !== scope.marketId ||
      context.scope.tenantId !== scope.tenantId ||
      decision.materialEvidence.length !== availabilityMaterialOwners.length ||
      !availabilityMaterialOwners.every(
        (owner) => decision.materialEvidence.filter((entry) => entry.owner === owner).length === 1,
      )
    ) {
      return yield* new DemoSeedError({
        reason: `Availability did not prove the exact current Akros offer (${decision.outcome}, ${decision.currentness}).`,
      });
    }
    return { evaluatedAt: decision.evaluatedAt, outcome: decision.outcome, sku: sample.sku };
  });

const program = Effect.gen(function* runProof() {
  const { shellOrigin } = yield* validateLocalFixtureTarget(resetChildEnvironment(yield* resetEnvironment));
  const input = yield* Schema.decodeUnknownEffect(AvailabilityProofInputSchema)(
    yield* Config.all({
      contextRef: Config.String('ONTOS_LOCAL_AVAILABILITY_CONTEXT_REF'),
      contextResolutionRef: Config.String('ONTOS_LOCAL_AVAILABILITY_RESOLUTION_REF'),
      contextRevision: Config.String('ONTOS_LOCAL_AVAILABILITY_CONTEXT_REVISION'),
      productId: Config.String('ONTOS_LOCAL_AVAILABILITY_PRODUCT_ID'),
    }),
  );
  const email = yield* Config.String('ONTOS_LOCAL_AVAILABILITY_BUYER_EMAIL');
  const password = yield* Config.Redacted('ONTOS_LOCAL_AVAILABILITY_BUYER_PASSWORD');
  if (!email.endsWith('.example')) {
    return yield* new DemoSeedError({
      reason: 'Use Singer’s local .example buyer session, not a hosted demo identity.',
    });
  }
  const client = yield* Effect.acquireRelease(
    connectSeedClient(
      { legalEntityId: scope.legalEntityId, shellUrl: shellOrigin, tenantId: scope.tenantId },
      email,
      password,
    ),
    (session) => Effect.ignore(session.signOut),
  );
  const result = yield* readLocalCommerceAvailability(client, input);
  return yield* Console.log(
    `${result.sku}: ${result.outcome} at ${result.evaluatedAt} (informational, no reservation).`,
  );
});

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    program.pipe(
      Effect.scoped,
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
      Effect.provide(NodeServices.layer),
      Effect.tapError((error) => Console.error(Schema.is(DemoSeedError)(error) ? error.reason : String(error))),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
