import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import type { AccessPrincipalKind } from '@app/core-runtime/access/enforcement';
import {
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { selectionStockMeaningRead } from '../../src/api/selection-stock-meaning.read.ts';

/*
 * Who may ask Catalog what exactly a Selection, Unit and Quantity mean for stock (#1805). Availability asks it before
 * it reads Inventory and Assortment before it decides purchase; nothing else may. The decision is Core's real gate over
 * this Read's own declaration: a change of the declared callers or workloads fails here, not in a deployment.
 */
const tenantId = '11111111-1111-4111-8111-111111111111';
const sellerId = '33333333-3333-4333-8333-333333333333';
const workloadPrincipalId = '44444444-4444-4444-8444-444444444444';
const callerPrincipalId = '66666666-6666-4666-8666-666666666666';
const storefrontWorkload = 'commerce.storefront-client';
const now = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-12T12:00:00Z'));

const scopeOf = (caller?: string): OperationalScope => {
  const context = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '55555555-5555-4555-8555-555555555555',
    authContextRef: 'selection-stock-meaning-session',
    authMethod: 'api_key',
    legalEntityId: sellerId,
    principalId: workloadPrincipalId,
    tenantId,
  });
  const trusted = trustVerifiedGatewayPrincipalContext(
    context,
    'c'.repeat(64),
    undefined,
    caller === undefined
      ? undefined
      : { appId: caller, buildMarker: 'stock-meaning-caller-build', principalId: callerPrincipalId },
  );
  return preserveSystemPrincipalContextTrust(trusted, { ...trusted, correlationId: 'stock-meaning-gate-test' });
};

const gateOf = (input: { readonly boundKeys: readonly string[]; readonly kind: AccessPrincipalKind }) =>
  makeAccessDecisionService({
    // The workload holds no role: only the Read's own actor declaration can admit it.
    authorityFor: () => ({
      readCells: () => Effect.succeed([]),
      readCellsMany: (queries) => Effect.succeed(queries.map(() => [])),
      readCompanyOwnership: () => Effect.succeed(true),
      readConnection: () => Effect.succeed(Option.none()),
      readScope: () => Effect.succeed(Option.none()),
      readTeamIds: () => Effect.succeed([]),
    }),
    check: { checkBulk: (items) => Effect.succeed(items.map(() => ({ permissionship: 'has' }))) },
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
    principalKinds: { readKind: () => Effect.succeed(Option.some(input.kind)) },
    workloadBindings: {
      // The workload is registered in the seller company only: another company's scope finds no registration.
      readWorkloadAuthority: (query) => {
        const registered = query.principalId === workloadPrincipalId && query.tenantId === tenantId;
        return Effect.succeed({
          activeCompanyIds: new Set(registered ? [LegalEntityIdSchema.make(sellerId)] : []),
          workloadKeys: new Set(registered ? input.boundKeys : []),
        });
      },
    },
  });

const decide = (gate: ReturnType<typeof gateOf>, scope: OperationalScope) =>
  gate.decide({
    carrier: selectionStockMeaningRead.descriptor,
    legalEntityScope: selectionStockMeaningRead.descriptor.legalEntityScope,
    now,
    scope,
  });

it.effect(
  'admits Assortment and Availability for the bound storefront workload, and refuses every other caller or workload',
  () =>
    Effect.gen(function* refusesNonAdmittedCallers() {
      const { accessActor } = selectionStockMeaningRead.descriptor;
      expect(accessActor).toMatchObject({
        callers: ['assortment', 'availability'],
        subject: 'identity',
        subjectWorkloads: [storefrontWorkload],
      });
      const bound = gateOf({ boundKeys: [storefrontWorkload], kind: 'integration' });

      for (const caller of ['assortment', 'availability']) {
        expect((yield* decide(bound, scopeOf(caller))).outcome, caller).toBe('ALLOWED');
      }

      // The edge, Pricing, Search and Inventory are not callers of this Read.
      for (const caller of ['commerce-storefront-api', 'pricing', 'commerce-search', 'inventory', 'foreign-module']) {
        const refused = yield* decide(bound, scopeOf(caller));
        expect(refused.outcome, caller).toBe('DENIED');
        expect(
          refused.reasons.map(({ code }) => code),
          caller,
        ).toContain('deny.actor_unbound');
      }
      // The workload asking directly, with no admitted module between, is refused too.
      expect((yield* decide(bound, scopeOf())).outcome).toBe('DENIED');

      // The admitted caller is not enough: the subject must hold the storefront workload binding, still active.
      for (const keys of [[], ['commerce.pricing.source-write']] as const) {
        const unbound = yield* decide(gateOf({ boundKeys: keys, kind: 'integration' }), scopeOf('assortment'));
        expect(unbound.outcome, keys.join(',')).toBe('DENIED');
      }
    }),
);
