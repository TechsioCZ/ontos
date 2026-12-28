import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import {
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { assortmentSelectionAssessmentV1Read } from '../../src/api/assortment-selection-assessment-v1.read.ts';
import { assortmentSetCompositionV1Read } from '../../src/api/assortment-set-composition-v1.read.ts';

/*
 * Who may ask Catalog about the exact Selection and the Set composition a PURCHASE decision of Assortment rests on. Both
 * answers are buyer-independent, so each Read admits one calling module and only for the storefront client the request
 * acts for: no customer is relayed and no delegation pair is involved. The decision is Core's real gate over each Read's
 * own declaration.
 */
const tenantId = '11111111-1111-4111-8111-111111111111';
const workloadPrincipalId = '44444444-4444-4444-8444-444444444444';
const callerPrincipalId = '66666666-6666-4666-8666-666666666666';
const storefrontWorkload = 'commerce.storefront-client';
const now = DateTime.toDateUtc(DateTime.makeUnsafe('2026-12-22T12:00:00Z'));

const scopeOf = (caller?: string): OperationalScope => {
  const context = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '55555555-5555-4555-8555-555555555555',
    authContextRef: 'assortment-purchase-owner-session',
    authMethod: 'api_key',
    principalId: workloadPrincipalId,
    tenantId,
  });
  const trusted = trustVerifiedGatewayPrincipalContext(
    context,
    'c'.repeat(64),
    undefined,
    caller === undefined
      ? undefined
      : { appId: caller, buildMarker: 'assortment-purchase-owner-build', principalId: callerPrincipalId },
  );
  return preserveSystemPrincipalContextTrust(trusted, { ...trusted, correlationId: 'assortment-purchase-owner-test' });
};

const gateOf = (boundKeys: readonly string[]) =>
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
    principalKinds: { readKind: () => Effect.succeed(Option.some('integration' as const)) },
    workloadBindings: {
      readWorkloadAuthority: (query) =>
        Effect.succeed({
          activeCompanyIds: new Set(),
          workloadKeys: new Set(
            query.principalId === workloadPrincipalId && query.tenantId === tenantId ? boundKeys : [],
          ),
        }),
    },
  });

/*
 * The Set composition is the one answer the Storefront API edge also asks (E29 D2): it states a Set's pinned required
 * components to Assortment for one Cart candidate. The selection assessment stays Assortment's alone.
 */
const reads = [
  ['assortment-selection-assessment-v1', assortmentSelectionAssessmentV1Read, ['assortment']],
  ['assortment-set-composition-v1', assortmentSetCompositionV1Read, ['assortment', 'commerce-storefront-api']],
] as const;

for (const [name, read, admitted] of reads) {
  it.effect(
    `${name} admits exactly ${admitted.join(' and ')} for the bound storefront client, and refuses every other caller`,
    () =>
      Effect.gen(function* refusesNonAdmittedCallers() {
        expect(read.descriptor.accessActor).toMatchObject({
          callers: admitted,
          subject: 'identity',
          subjectWorkloads: [storefrontWorkload],
        });
        expect(read.descriptor.legalEntityScope).toBe('forbidden');
        const decide = (gate: ReturnType<typeof gateOf>, scope: OperationalScope) =>
          gate.decide({
            carrier: read.descriptor,
            legalEntityScope: read.descriptor.legalEntityScope,
            now,
            scope,
          });
        const bound = gateOf([storefrontWorkload]);

        for (const caller of admitted) {
          expect((yield* decide(bound, scopeOf(caller))).outcome, caller).toBe('ALLOWED');
        }

        const refusedCallers = [
          'assortment',
          'commerce-storefront-api',
          'commerce-cart',
          'availability',
          'pricing',
          'foreign-module',
        ].filter((caller) => !admitted.some((allowed) => allowed === caller));
        for (const caller of refusedCallers) {
          const refused = yield* decide(bound, scopeOf(caller));
          expect(refused.outcome, caller).toBe('DENIED');
          expect(
            refused.reasons.map(({ code }) => code),
            caller,
          ).toContain('deny.actor_unbound');
        }
        // The storefront client asking directly, with no admitted module between, is refused too.
        expect((yield* decide(bound, scopeOf())).outcome).toBe('DENIED');

        // The admitted caller is not enough: the subject must hold the storefront workload binding, still active.
        for (const keys of [[], ['commerce.pricing.source-write']] as const) {
          for (const caller of admitted) {
            const unbound = yield* decide(gateOf(keys), scopeOf(caller));
            expect(unbound.outcome, `${caller}:${keys.join(',')}`).toBe('DENIED');
          }
        }
      }),
  );
}
