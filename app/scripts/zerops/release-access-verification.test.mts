import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, DateTime, Effect, FileSystem, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { PLATFORM_TENANT } from '../../packages/core-runtime/src/auth/module-credentials.ts';

import {
  RELEASE_ACCESS_BOOTSTRAP_REMEDIATION,
  RELEASE_ACCESS_DRIFT_REMEDIATION,
  RELEASE_ACCESS_VERIFICATION_STATUS_FILE,
  ReleaseAccessVerificationError,
  checkTenantAccess,
  loadReleaseAccessConfiguration,
  reconcileAndProveTenant,
  recordReleaseAccessVerification,
  releaseAccessVerificationFailure,
  releaseAccessVerificationStatus,
  verifyReleaseAccessWith,
  verifyTenantAccessIntent,
  verifyTenantProjection,
} from './release-access-verification.mts';
import type {
  ReleaseAccessDriftFact,
  ReleaseAccessIntentFacts,
  ReleaseAccessProjectionFacts,
} from './release-access-verification.mts';

const ACTIVE_TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const SUSPENDED_TENANT = '33333333-3333-4333-8333-333333333333';
const THIRD_TENANT = '44444444-4444-4444-8444-444444444444';

const completeIntent = { members: [{}], owners: [{}], scopes: [{}] };
const matchingProjection = { drift: [], ok: true, tupleCount: 12 };

/** One differing tuple, named as the engine schema names its kind. */
const drift = (
  kind: ReleaseAccessDriftFact['kind'],
  resourceType: string,
  relation: string,
  subject: ReleaseAccessDriftFact['relationship']['subject'],
): ReleaseAccessDriftFact => ({ kind, relationship: { relation, resourceType, subject } });
const roleGrant = (kind: ReleaseAccessDriftFact['kind']) =>
  drift(kind, 'access_capability', 'grant', { objectType: 'access_role' });

it('refuses an active Tenant whose intent carries no canonical authority', () => {
  const problem = verifyTenantAccessIntent({
    intent: { members: [], owners: [], scopes: [] },
    tenantId: ACTIVE_TENANT,
  });
  expect(problem?.tenantId).toBe(ACTIVE_TENANT);
});

it('refuses a Tenant whose scopes exist but whose owner membership does not', () => {
  const problem = verifyTenantAccessIntent({
    intent: { members: [{}], owners: [], scopes: [{}] },
    tenantId: ACTIVE_TENANT,
  });
  expect(problem?.tenantId).toBe(ACTIVE_TENANT);
});

it('refuses a Tenant whose projection differs from its intent', () => {
  const problem = verifyTenantProjection({
    tenantId: ACTIVE_TENANT,
    verification: { drift: [roleGrant('missing'), roleGrant('unexpected')], ok: false, tupleCount: 12 },
  });
  expect(problem?.tenantId).toBe(ACTIVE_TENANT);
});

it('accepts a Tenant whose intent is complete and whose projection matches', () => {
  expect(verifyTenantAccessIntent({ intent: completeIntent, tenantId: ACTIVE_TENANT })).toBeUndefined();
  expect(verifyTenantProjection({ tenantId: ACTIVE_TENANT, verification: matchingProjection })).toBeUndefined();
});

/**
 * An engine the previous release projected: until this release's Core writer reconciles the Tenant, it differs from
 * this release's reading of intent by `before`; afterwards it holds `after`.
 */
const previousReleaseEngine = (before: ReleaseAccessProjectionFacts, after: ReleaseAccessProjectionFacts) => {
  const reconciled: string[] = [];
  const state = { reconciled, verified: 0 };
  return {
    engine: {
      verify: () =>
        Effect.sync(() => {
          state.verified += 1;
          return state.reconciled.length === 0 ? before : after;
        }),
    },
    reconcile: (tenantId: string) =>
      Effect.sync(() => {
        state.reconciled.push(tenantId);
        return { deletions: 1, touches: 3 };
      }),
    state,
  };
};
const previousReading = {
  drift: [roleGrant('missing'), roleGrant('missing'), roleGrant('unexpected')],
  ok: false,
  tupleCount: 12,
};

/**
 * The step as the boot runs it, both passes over the given Tenants: pass one through `checkTenantAccess`, pass two
 * through `reconcileAndProveTenant`, each Tenant reading the intent given for it.
 */
const bothPasses = (
  intents: Readonly<Record<string, ReleaseAccessIntentFacts>>,
  { engine, reconcile }: ReturnType<typeof previousReleaseEngine>,
) => {
  const readIntent = (tenantId: string) => Effect.succeed(intents[tenantId] ?? completeIntent);
  return verifyReleaseAccessWith({
    checkTenant: (tenantId) => checkTenantAccess({ engine, readIntent: readIntent(tenantId), tenantId }),
    inventory: { tenants: Object.keys(intents).map((tenantId) => ({ status: 'active', tenantId })) },
    reconcileTenant: ({ tenantId }) =>
      reconcileAndProveTenant({ engine, readIntent: readIntent(tenantId), reconcile, tenantId }),
  });
};

it.effect("brings a canonical Tenant the previous release projected to this release's reading, then proves it", () =>
  Effect.gen(function* reconcilesThenProves() {
    const previous = previousReleaseEngine(previousReading, matchingProjection);
    const result = yield* bothPasses({ [ACTIVE_TENANT]: completeIntent }, previous);
    expect(previous.state.reconciled).toEqual([ACTIVE_TENANT]);
    // Proven before (to decide) and after (to prove) the reconcile, from a fresh read of intent.
    expect(previous.state.verified).toBe(2);
    expect(result).toEqual({ reconciled: 1, tenants: 1, tuples: 12, verified: 1 });
  }),
);

it.effect("writes nothing for a Tenant whose projection already equals this release's reading", () =>
  Effect.gen(function* leavesEqualAlone() {
    const previous = previousReleaseEngine(matchingProjection, matchingProjection);
    const result = yield* bothPasses({ [ACTIVE_TENANT]: completeIntent }, previous);
    expect(previous.state.reconciled).toEqual([]);
    expect(result).toEqual({ reconciled: 0, tenants: 1, tuples: 12, verified: 1 });
  }),
);

for (const [name, intent] of [
  ['no scope', { members: [{}], owners: [{}], scopes: [] }],
  ['no owner', { members: [{}], owners: [], scopes: [{}] }],
  ['no member', { members: [], owners: [{}], scopes: [{}] }],
] as const) {
  it.effect(`refuses a Tenant with ${name} before it writes anything`, () =>
    Effect.gen(function* refusesImproperTenant() {
      const previous = previousReleaseEngine(previousReading, matchingProjection);
      const problem = yield* bothPasses({ [ACTIVE_TENANT]: intent }, previous).pipe(Effect.flip);
      expect(previous.state.reconciled).toEqual([]);
      expect(previous.state.verified).toBe(0);
      expect(problem.tenantId).toBe(ACTIVE_TENANT);
    }),
  );
}

it.effect('writes no Tenant when another refuses: a differing proper Tenant is left as it is', () =>
  Effect.gen(function* refusesBeforeAnyWrite() {
    const previous = previousReleaseEngine(previousReading, matchingProjection);
    // The first Tenant (in the step's order) differs and is proper; the second has no owner membership.
    const problem = yield* bothPasses(
      { [ACTIVE_TENANT]: completeIntent, [OTHER_TENANT]: { members: [{}], owners: [], scopes: [{}] } },
      previous,
    ).pipe(Effect.flip);
    expect(previous.state.reconciled).toEqual([]);
    expect(problem.tenantId).toBe(OTHER_TENANT);
  }),
);

it.effect('refuses a Tenant still apart from intent after the reconcile', () =>
  Effect.gen(function* refusesLastingDrift() {
    const previous = previousReleaseEngine(previousReading, {
      drift: [roleGrant('unexpected')],
      ok: false,
      tupleCount: 12,
    });
    const problem = yield* bothPasses({ [ACTIVE_TENANT]: completeIntent }, previous).pipe(Effect.flip);
    expect(previous.state.reconciled).toEqual([ACTIVE_TENANT]);
    expect(problem.tenantId).toBe(ACTIVE_TENANT);
  }),
);

/** A pass-one result for a Tenant: equal to intent, or differing from it. */
const checked = (tenantId: string, ok: boolean) =>
  Effect.succeed({ tenantId, verification: { drift: ok ? [] : [roleGrant('missing')], ok, tupleCount: 3 } });

it.effect('verifies every active Tenant and skips suspended ones', () =>
  Effect.gen(function* verifiesActiveTenants() {
    const asked: string[] = [];
    const result = yield* verifyReleaseAccessWith({
      checkTenant: (tenantId) => {
        asked.push(tenantId);
        return checked(tenantId, tenantId !== OTHER_TENANT);
      },
      inventory: {
        tenants: [
          { status: 'suspended', tenantId: SUSPENDED_TENANT },
          { status: 'active', tenantId: OTHER_TENANT },
          { status: 'active', tenantId: ACTIVE_TENANT },
        ],
      },
      reconcileTenant: () => Effect.succeed({ reconciled: true, tuples: 3 }),
    });
    expect(asked.toSorted()).toEqual([ACTIVE_TENANT, OTHER_TENANT]);
    expect(result).toEqual({ reconciled: 1, tenants: 2, tuples: 6, verified: 2 });
  }),
);

it.effect('never asks the platform tenant for people, scopes or an owner', () =>
  Effect.gen(function* skipsPlatformTenant() {
    const asked: string[] = [];
    const result = yield* verifyReleaseAccessWith({
      checkTenant: (tenantId) => {
        asked.push(tenantId);
        return Effect.succeed({ tenantId, verification: { drift: [], ok: true, tupleCount: 1 } });
      },
      inventory: {
        tenants: [
          { status: 'active', tenantId: PLATFORM_TENANT.tenantId },
          { status: 'active', tenantId: ACTIVE_TENANT },
        ],
      },
      reconcileTenant: () => Effect.die('an equal Tenant is never reconciled'),
    });
    expect(asked).toEqual([ACTIVE_TENANT]);
    expect(result).toEqual({ reconciled: 0, tenants: 1, tuples: 1, verified: 1 });
  }),
);

it.effect('fails closed when one active Tenant cannot be proven', () =>
  Effect.gen(function* failsClosed() {
    const failure = yield* verifyReleaseAccessWith({
      checkTenant: (tenantId) => checked(tenantId, tenantId === ACTIVE_TENANT),
      inventory: {
        tenants: [
          { status: 'active', tenantId: ACTIVE_TENANT },
          { status: 'active', tenantId: OTHER_TENANT },
        ],
      },
      reconcileTenant: ({ tenantId }) =>
        Effect.fail(
          new ReleaseAccessVerificationError({
            reason: 'refused',
            remediation: RELEASE_ACCESS_DRIFT_REMEDIATION,
            tenantId,
          }),
        ),
    }).pipe(Effect.flip);
    expect(failure.tenantId).toBe(OTHER_TENANT);
  }),
);

it.effect("decides every Tenant and identifies the first refusal, never cutting off another Tenant's step", () =>
  Effect.gen(function* namesEveryRefusal() {
    const decided: string[] = [];
    const reconciled: string[] = [];
    const problem = yield* verifyReleaseAccessWith({
      checkTenant: (tenantId) =>
        Effect.sync(() => decided.push(tenantId)).pipe(
          Effect.andThen(
            tenantId === ACTIVE_TENANT
              ? checked(tenantId, false)
              : Effect.fail(
                  new ReleaseAccessVerificationError({
                    reason: `refused ${tenantId}`,
                    remediation: tenantId === OTHER_TENANT ? 'drift' : RELEASE_ACCESS_BOOTSTRAP_REMEDIATION,
                    tenantId,
                  }),
                ),
          ),
        ),
      inventory: {
        tenants: [
          { status: 'active', tenantId: ACTIVE_TENANT },
          { status: 'active', tenantId: OTHER_TENANT },
          { status: 'active', tenantId: THIRD_TENANT },
        ],
      },
      reconcileTenant: ({ tenantId }) =>
        Effect.sync(() => {
          reconciled.push(tenantId);
          return { reconciled: true, tuples: 1 };
        }),
    }).pipe(Effect.flip);
    expect(decided.toSorted()).toEqual([ACTIVE_TENANT, OTHER_TENANT, THIRD_TENANT]);
    expect(reconciled).toEqual([]);
    expect(problem.tenantId).toBe(OTHER_TENANT);
  }),
);

it.effect('reconciles every differing Tenant and identifies the first remaining difference', () =>
  Effect.gen(function* reconcilesEveryDiffering() {
    const reconciled: string[] = [];
    const problem = yield* verifyReleaseAccessWith({
      checkTenant: (tenantId) => checked(tenantId, false),
      inventory: {
        tenants: [
          { status: 'active', tenantId: ACTIVE_TENANT },
          { status: 'active', tenantId: OTHER_TENANT },
          { status: 'active', tenantId: THIRD_TENANT },
        ],
      },
      reconcileTenant: ({ tenantId }) =>
        Effect.sync(() => reconciled.push(tenantId)).pipe(
          Effect.andThen(
            tenantId === ACTIVE_TENANT
              ? Effect.succeed({ reconciled: true, tuples: 1 })
              : Effect.fail(
                  new ReleaseAccessVerificationError({
                    reason: `still differs ${tenantId}`,
                    remediation: RELEASE_ACCESS_DRIFT_REMEDIATION,
                    tenantId,
                  }),
                ),
          ),
        ),
    }).pipe(Effect.flip);
    expect(reconciled.toSorted()).toEqual([ACTIVE_TENANT, OTHER_TENANT, THIRD_TENANT]);
    expect(problem.tenantId).toBe(OTHER_TENANT);
  }),
);

const refusal = (environment: Record<string, string>) =>
  loadReleaseAccessConfiguration(ConfigProvider.fromUnknown(environment)).pipe(
    Effect.flip,
    Effect.map(Schema.is(ReleaseAccessVerificationError)),
  );
const stageSpiceDb = {
  SPICEDB_CA_CERT: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
  SPICEDB_ENDPOINT: 'spicedb:50051',
  SPICEDB_PRESHARED_KEY: 'withheld-key',
  ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
};

it.effect('refuses outside stage and against any SpiceDB other than the fixed stage endpoint', () =>
  Effect.gen(function* refusesTargets() {
    const accepted = yield* loadReleaseAccessConfiguration(ConfigProvider.fromUnknown(stageSpiceDb));
    expect(accepted.endpoint).toBe('spicedb:50051');
    expect(yield* refusal({ ...stageSpiceDb, ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'production' })).toBe(true);
    expect(yield* refusal({ ...stageSpiceDb, SPICEDB_ENDPOINT: 'spicedb.example:443' })).toBe(true);
  }),
);

it.layer(NodeServices.layer)((suite) => {
  suite.effect('records the verification as a readable status file under the workspace', () =>
    Effect.gen(function* recordsStatus() {
      const fs = yield* FileSystem.FileSystem;
      const workspace = yield* fs.makeTempDirectoryScoped();
      yield* recordReleaseAccessVerification(workspace, {
        ...releaseAccessVerificationStatus('r1', { reconciled: 1, tenants: 2, tuples: 8, verified: 2 }),
        finishedAt: DateTime.makeUnsafe('2026-11-05T12:00:00Z'),
      });
      const text = yield* fs.readFileString(`${workspace}/${RELEASE_ACCESS_VERIFICATION_STATUS_FILE}`);
      expect(JSON.parse(text)).toEqual({
        finishedAt: '2026-11-05T12:00:00.000Z',
        outcome: 'verified',
        reconciled: 1,
        revision: 'r1',
        tenants: 2,
        tuples: 8,
        verified: 2,
      });
    }),
  );

  suite.effect('records a refusal with its revision', () =>
    Effect.gen(function* recordsFailure() {
      const fs = yield* FileSystem.FileSystem;
      const workspace = yield* fs.makeTempDirectoryScoped();
      yield* recordReleaseAccessVerification(workspace, {
        ...releaseAccessVerificationFailure(
          'r2',
          new ReleaseAccessVerificationError({
            reason: `Active Tenant ${ACTIVE_TENANT} has no canonical access scope`,
            remediation: RELEASE_ACCESS_BOOTSTRAP_REMEDIATION,
            tenantId: ACTIVE_TENANT,
          }),
        ),
        finishedAt: DateTime.makeUnsafe('2026-11-05T12:00:00Z'),
      });
      const text = yield* fs.readFileString(`${workspace}/${RELEASE_ACCESS_VERIFICATION_STATUS_FILE}`);
      const status = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ outcome: Schema.Literal('failed'), revision: Schema.String })),
      )(text);
      expect(status.outcome).toBe('failed');
      expect(status.revision).toBe('r2');
    }),
  );
});
