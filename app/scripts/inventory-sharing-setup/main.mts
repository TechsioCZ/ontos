#!/usr/bin/env node
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, Layer, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { FetchHttpClient } from 'effect/http';
import { EstablishStockSharingEligibilityResultSchema } from '../../verticals/inventory/shared/actions/establish-stock-sharing-eligibility.ts';
import {
  StockSharingEligibilityScopeSchema,
  StockSharingEligibilitySubjectSchema,
} from '../../verticals/inventory/shared/domain/stock-sharing-eligibility.ts';
import { executeEstablishStockSharingEligibilityWithAuthorization } from '../../verticals/inventory/src/api/establish-stock-sharing-eligibility-action-client.ts';
import { executeStockSharingPositionPageWithAuthorization } from '../../verticals/inventory/src/api/stock-sharing-position-page-client.ts';
import { operatorSession, SetupFailure } from './operator.mts';
import { runSetup, setupTarget } from './plan.mts';
import type { SharingOwner } from './plan.mts';

const sameScope = Schema.toEquivalence(StockSharingEligibilityScopeSchema);
const sameSubject = Schema.toEquivalence(StockSharingEligibilitySubjectSchema);
const sharingOwner = (authority: ReturnType<Effect.Success<ReturnType<typeof operatorSession>>>): SharingOwner => ({
  establish: (payload, idempotencyKey) =>
    authority.pipe(
      Effect.flatMap(({ authorization, correlation, options }) =>
        executeEstablishStockSharingEligibilityWithAuthorization(payload, authorization, correlation, {
          ...options,
          idempotencyKey,
        }).pipe(
          Effect.mapError(
            () =>
              new SetupFailure({
                reason: 'Establish Action refused or unavailable; check the operator grants and Commerce scope',
              }),
          ),
          Effect.flatMap((result) =>
            Schema.is(EstablishStockSharingEligibilityResultSchema)(result) &&
            result.lifecycle === 'CURRENT' &&
            sameScope(payload.scope, result.scope) &&
            sameSubject(payload.subject, result.subject)
              ? Effect.void
              : Effect.fail(new SetupFailure({ reason: 'No matching committed relation; check pending approvals' })),
          ),
        ),
      ),
    ),
  page: (input) =>
    authority.pipe(
      Effect.flatMap(({ authorization, correlation, options }) =>
        executeStockSharingPositionPageWithAuthorization(input, authorization, correlation, options).pipe(
          Effect.mapError(
            () =>
              new SetupFailure({
                reason: 'Inventory Position page refused or unavailable; coverage not verified',
              }),
          ),
        ),
      ),
    ),
});
const cli = Command.make(
  'inventory-sharing-setup',
  {
    apply: Flag.Boolean('apply').pipe(Flag.withDefault(false)),
    customerConfigurationId: Flag.String('customer-configuration-id'),
    marketId: Flag.String('market-id'),
    sellerId: Flag.String('seller-id'),
    shellOrigin: Flag.String('shell-origin'),
    storefrontAppId: Flag.String('storefront-app-id'),
    tenantId: Flag.String('tenant-id'),
  },
  (args) =>
    Effect.gen(function* setup() {
      const target = yield* setupTarget(args);
      const authority = (yield* operatorSession(args))('inventory');
      const owner = sharingOwner(authority);
      const result = yield* runSetup(target, owner, args.apply);
      yield* Console.log({
        attempted: result.attempted,
        covered: result.covered,
        missing: result.missing.length,
        mode: args.apply ? 'apply' : 'dry-run',
      });
      for (const entry of result.missing) {
        yield* Console.log(entry);
      }
      if (result.stopped !== undefined || (args.apply && result.missing.length > 0)) {
        return yield* new SetupFailure({ reason: result.stopped ?? 'Some Positions still have no relation' });
      }
      return yield* Effect.void;
    }).pipe(Effect.tapError(({ reason }) => Console.error(reason))),
).pipe(
  Command.withDescription(`Check every Current Inventory Position for an applicable B2C sharing relation. Dry run unless --apply. Supply the external Registry app id, not its UUID.
ONTOS_OPERATOR_API_KEY seller run permission: commerce.inventory.stock-sharing-eligibility.list; --apply additionally needs commerce.inventory.stock-sharing-eligibility.establish.
Establish validates the Market and storefront live. Grants are per Position and restricted to this exact Market and application. Existing grants are never replaced. Recheck after each import; missing must reach zero before cutover.`),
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
