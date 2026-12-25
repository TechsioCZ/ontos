import {
  AccessDecisionLive,
  AccessDecisionLog,
  AccessIntent,
  AccessPrincipalKindSource,
  DecisionCheck,
  LegalEntityCandidates,
} from '@app/core-runtime/access/enforcement';
import type { AccessDecisionLogEntry, PrincipalKindQuery } from '@app/core-runtime/access/enforcement';
import {
  makeActionTestAccessFences,
  makeTestActionAccessPorts,
  testActionAccessScopeIds,
} from '@app/core-runtime/testing/actions';
import type { ActionTestAccessFenceQuery } from '@app/core-runtime/testing/actions';
import { Effect, Layer } from 'effect';
import { expect } from 'effect-rstest';

import { createTaxRuleAction } from '../../src/actions/create-tax-rule.action.ts';

export const makeTaxGovernanceAccessFixture = Effect.fn('TaxProductionRuntimeTest.accessPorts')(
  function* accessPorts(input: {
    readonly fenceState: 'Ready' | 'Changing' | 'missing';
    readonly grantedSellers: readonly string[];
    readonly graphAnswer: 'has' | 'none' | 'error';
    readonly principalId: string;
    readonly sellerA: string;
    readonly sellerB: string;
    readonly tenantId: string;
    readonly transactionOpen: () => boolean;
  }) {
    const { principalId, sellerA, sellerB, tenantId } = input;
    expect(input.grantedSellers.every((seller) => seller === sellerA)).toBe(true);
    const declaration = createTaxRuleAction.descriptor.accessDeclaration;
    if (declaration === undefined) {
      return yield* Effect.die('The original Tax Action must publish its capability');
    }
    const capabilityKey: string = declaration.key;
    expect(capabilityKey).toBe('commerce.tax.tax-rule.create');
    const script = { legalEntityIds: [sellerA, sellerB], principalId, tenantId };
    const { legalEntityScopeIds, tenantContextScopeId } = testActionAccessScopeIds(script);
    const granted = testActionAccessScopeIds({ ...script, legalEntityIds: input.grantedSellers });
    const ports = makeTestActionAccessPorts({
      ...script,
      grants: (query) =>
        query.tenantId === tenantId &&
        query.capabilityKey === capabilityKey &&
        query.mode === 'run' &&
        granted.legalEntityScopeIds.includes(query.scopeId),
    });
    const fences = yield* makeActionTestAccessFences([
      { revision: 7, scopeId: tenantContextScopeId, state: 'Ready', tenantId },
      ...legalEntityScopeIds.flatMap((scopeId, index) => {
        const legalEntityId = script.legalEntityIds[index];
        if (legalEntityId === undefined || (legalEntityId === sellerA && input.fenceState === 'missing')) {
          return [];
        }
        const state =
          legalEntityId === sellerA && input.fenceState === 'Changing' ? ('Changing' as const) : ('Ready' as const);
        return [{ legalEntityId, revision: 7, scopeId, state, tenantId }];
      }),
    ]);
    const kindQueries: PrincipalKindQuery[] = [];
    const decisions: AccessDecisionLogEntry[] = [];
    const record = (entry: AccessDecisionLogEntry) => {
      expect(entry.scope).toMatchObject({ principalId, tenantId });
      expect(entry.capability.capabilityKey).toBe(capabilityKey);
      expect(entry.mode).toBe('run');
      expect(entry.target).toBeUndefined();
      expect(entry.scopeId).toBe(legalEntityScopeIds[script.legalEntityIds.indexOf(entry.scope.legalEntityId ?? '')]);
      decisions.push(entry);
    };
    let remoteChecks = 0;
    const layers = Layer.mergeAll(
      Layer.succeed(AccessIntent, ports.intent),
      Layer.succeed(AccessPrincipalKindSource, {
        readKind: (query, transaction) => {
          expect(query.scope.tenantId).toBe(tenantId);
          expect(query.principalId).toBe(principalId);
          kindQueries.push(query);
          return ports.principalKinds.readKind(query, transaction);
        },
      }),
      Layer.succeed(AccessDecisionLog, {
        record: (entry) => Effect.sync(() => record(entry)),
        recordAll: (entries) =>
          Effect.sync(() => {
            for (const entry of entries) {
              record(entry);
            }
          }),
      }),
      Layer.succeed(LegalEntityCandidates, ports.candidates),
      Layer.succeed(DecisionCheck, {
        checkBulk: (items, freshness) => {
          expect(input.transactionOpen()).toBe(false);
          expect(freshness).toBeUndefined();
          expect(items.map((item) => item.permission)).toEqual(['use', 'run_all_grant', 'eligible', 'member']);
          remoteChecks += 1;
          return ports.check.checkBulk(items, freshness).pipe(
            Effect.map((answers) => {
              expect(answers.map((answer) => answer.permissionship)).toEqual(['has', 'has', 'has', 'has']);
              return answers.map(() => ({ permissionship: input.graphAnswer }));
            }),
          );
        },
      }),
    );
    return {
      decisions,
      kindQueries,
      layer: AccessDecisionLive.pipe(Layer.provideMerge(layers)),
      readFence: (query: ActionTestAccessFenceQuery) => fences.read(query),
      remoteChecks: () => remoteChecks,
    };
  },
);
