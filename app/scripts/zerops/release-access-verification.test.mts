import { readFileSync } from 'node:fs';

import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Console, DateTime, Effect, Exit, FileSystem, Schema } from 'effect';
import { TestConsole } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { PLATFORM_TENANT } from '../../packages/core-runtime/src/auth/module-credentials.ts';

import {
  RELEASE_ACCESS_BOOTSTRAP_REMEDIATION,
  RELEASE_ACCESS_DRIFT_REMEDIATION,
  RELEASE_ACCESS_VERIFICATION_STATUS_FILE,
  ReleaseAccessVerificationError,
  SCHEMA_CUTOVER_REMEDIATION,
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

const gateSource = readFileSync(new URL('release-access-verification.mts', import.meta.url), 'utf-8');

const ACTIVE_TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const SUSPENDED_TENANT = '33333333-3333-4333-8333-333333333333';
const THIRD_TENANT = '44444444-4444-4444-8444-444444444444';

const NO_OWNER = 'no canonical owner membership';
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
const assignmentHolder = (kind: ReleaseAccessDriftFact['kind']) =>
  drift(kind, 'access_role', 'assignee', { objectType: 'access_assignment', relation: 'holder' });

it('refuses an active Tenant whose intent carries no canonical authority', () => {
  const problem = verifyTenantAccessIntent({
    intent: { members: [], owners: [], scopes: [] },
    tenantId: ACTIVE_TENANT,
  });
  expect(problem?.reason).toContain(ACTIVE_TENANT);
  expect(problem?.reason).toContain('no canonical access scope');
  expect(problem?.remediation).toBe(RELEASE_ACCESS_BOOTSTRAP_REMEDIATION);
  expect(problem?.tenantId).toBe(ACTIVE_TENANT);
});

it('refuses a Tenant whose scopes exist but whose owner membership does not', () => {
  const problem = verifyTenantAccessIntent({
    intent: { members: [{}], owners: [], scopes: [{}] },
    tenantId: ACTIVE_TENANT,
  });
  expect(problem?.reason).toContain(NO_OWNER);
});

it('refuses a Tenant whose projection differs from its intent', () => {
  const problem = verifyTenantProjection({
    tenantId: ACTIVE_TENANT,
    verification: { drift: [roleGrant('missing'), roleGrant('unexpected')], ok: false, tupleCount: 12 },
  });
  expect(problem?.reason).toContain('2 tuple(s) that differ from its intent');
  expect(problem?.reason).toContain(ACTIVE_TENANT);
});

it('names the tuples a still differing projection lacks and holds extra, by kind, with no object id', () => {
  const problem = verifyTenantProjection({
    tenantId: ACTIVE_TENANT,
    verification: {
      drift: [
        roleGrant('missing'),
        roleGrant('missing'),
        assignmentHolder('missing'),
        roleGrant('unexpected'),
        drift('stale', 'access_capability', 'grant', { objectType: 'access_role' }),
      ],
      ok: false,
      tupleCount: 12,
    },
  });
  expect(problem?.reason).toContain(
    'the engine lacks 3 (access_capability#grant@access_role 2, access_role#assignee@access_assignment#holder 1); holds extra 1 (access_capability#grant@access_role 1); holds with other content 1 (access_capability#grant@access_role 1)',
  );
  // A canonical Tenant gets the advice of a canonical Tenant, never the bootstrap one.
  expect(problem?.remediation).toBe(RELEASE_ACCESS_DRIFT_REMEDIATION);
  expect(problem?.remediation).not.toContain('canonical access bootstrap');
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

for (const [name, intent, reason] of [
  ['no scope', { members: [{}], owners: [{}], scopes: [] }, 'no canonical access scope'],
  ['no owner', { members: [{}], owners: [], scopes: [{}] }, NO_OWNER],
  ['no member', { members: [], owners: [{}], scopes: [{}] }, NO_OWNER],
] as const) {
  it.effect(`refuses a Tenant with ${name} before it writes anything, with the bootstrap remediation`, () =>
    Effect.gen(function* refusesImproperTenant() {
      const previous = previousReleaseEngine(previousReading, matchingProjection);
      const problem = yield* bothPasses({ [ACTIVE_TENANT]: intent }, previous).pipe(Effect.flip);
      expect(problem.reason).toContain(reason);
      expect(problem.remediation).toBe(RELEASE_ACCESS_BOOTSTRAP_REMEDIATION);
      expect(previous.state.reconciled).toEqual([]);
      expect(previous.state.verified).toBe(0);
    }),
  );
}

it.effect(
  'writes no Tenant when another refuses: a differing proper Tenant is left as it is, both findings logged',
  () =>
    Effect.gen(function* refusesBeforeAnyWrite() {
      const previous = previousReleaseEngine(previousReading, matchingProjection);
      const output = yield* TestConsole.make;
      // The first Tenant (in the step's order) differs and is proper; the second has no owner membership.
      const problem = yield* bothPasses(
        { [ACTIVE_TENANT]: completeIntent, [OTHER_TENANT]: { members: [{}], owners: [], scopes: [{}] } },
        previous,
      ).pipe(Effect.flip, Effect.provideService(Console.Console, output));
      expect(previous.state.reconciled).toEqual([]);
      expect(problem.reason).toBe(
        `Active Tenant ${OTHER_TENANT} has no canonical owner membership; the release would serve it with no administrator`,
      );
      expect(problem.tenantId).toBe(OTHER_TENANT);
      expect(problem.remediation).toBe(RELEASE_ACCESS_BOOTSTRAP_REMEDIATION);
      expect(yield* output.logLines).toEqual([
        `[release-access] tenant ${ACTIVE_TENANT}: the engine lacks 2 (access_capability#grant@access_role 2); holds extra 1 (access_capability#grant@access_role 1) against this release's reading of its intent`,
        `[release-access] refused before any write: 1 Tenant(s) refused (${OTHER_TENANT}); 1 differing Tenant(s) left unreconciled (${ACTIVE_TENANT})`,
      ]);
    }),
);

it.effect('refuses a Tenant still apart from intent after the reconcile, with its counts by kind', () =>
  Effect.gen(function* refusesLastingDrift() {
    const previous = previousReleaseEngine(previousReading, {
      drift: [roleGrant('unexpected')],
      ok: false,
      tupleCount: 12,
    });
    const problem = yield* bothPasses({ [ACTIVE_TENANT]: completeIntent }, previous).pipe(Effect.flip);
    expect(previous.state.reconciled).toEqual([ACTIVE_TENANT]);
    expect(problem.reason).toContain('after this release reconciled it');
    expect(problem.reason).toContain('holds extra 1 (access_capability#grant@access_role 1)');
    expect(problem.remediation).toBe(RELEASE_ACCESS_DRIFT_REMEDIATION);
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
    const exit = yield* verifyReleaseAccessWith({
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
    }).pipe(Effect.exit);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain(OTHER_TENANT);
  }),
);

it.effect("decides every Tenant and names every refused one, never cutting off another Tenant's step", () =>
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
    expect(problem.reason).toBe(`refused ${OTHER_TENANT} | refused ${THIRD_TENANT}`);
    expect(problem.remediation).toBe(`drift ${RELEASE_ACCESS_BOOTSTRAP_REMEDIATION}`);
    expect(problem.tenantId).toBe(OTHER_TENANT);
  }),
);

it.effect('reconciles every differing Tenant and names every one that still differs', () =>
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
    expect(problem.reason).toBe(`still differs ${OTHER_TENANT} | still differs ${THIRD_TENANT}`);
    expect(problem.remediation).toBe(RELEASE_ACCESS_DRIFT_REMEDIATION);
  }),
);

const refusal = (environment: Record<string, string>) =>
  loadReleaseAccessConfiguration(ConfigProvider.fromUnknown(environment)).pipe(
    Effect.exit,
    Effect.map((exit) => JSON.stringify(exit)),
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
    const message = 'runs only on stage against the fixed stage SpiceDB';
    expect(yield* refusal({ ...stageSpiceDb, ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'production' })).toContain(message);
    expect(yield* refusal({ ...stageSpiceDb, SPICEDB_ENDPOINT: 'spicedb.example:443' })).toContain(message);
    expect(yield* refusal({ ...stageSpiceDb, SPICEDB_ENDPOINT: 'spicedb.example:443' })).not.toContain('withheld-key');
  }),
);

it('app-host verifies the release before publishing it, does not ignore a failure, and writes only through the Core writer', () => {
  const host = readFileSync(new URL('app-host.mts', import.meta.url), 'utf-8');
  const startup = host.indexOf('const startup = Effect.gen(function* startupSequence()');
  const verify = host.indexOf('verifyReleaseAccessIntent(releaseSnapshot)', startup);
  const proven = host.indexOf('yield* releaseAccessProof;');
  const publish = host.indexOf('yield* publishSnapshot(releaseSnapshot)');
  const openPort = host.indexOf('yield* openPublicPort', publish);
  expect(startup).toBeGreaterThan(-1);
  expect(verify).toBeGreaterThan(startup);
  // Its outcome is held (`Effect.exit`) while the keys are issued, never dropped.
  expect(host.slice(host.lastIndexOf('Effect.all(', verify), verify)).toContain('Effect.exit(');
  // Held beside the key issuing, then raised: a refusal stops the boot before publication.
  expect(proven).toBeGreaterThan(verify);
  expect(publish).toBeGreaterThan(proven);
  expect(openPort).toBeGreaterThan(publish);
  expect(host.slice(verify, proven)).not.toContain('Effect.ignore');
  const step = host.slice(host.indexOf('const verifyReleaseAccessIntent'), host.indexOf('// ONTOS_APP_HOST_PUBLISH'));
  expect(step).not.toContain('Effect.ignore');
  // The gate reconciles a differing Tenant only through the one Core writer (its fence, journal and verification),
  // never through the compiler's raw reconcile or an engine write of its own.
  const source = readFileSync(new URL('release-access-verification.mts', import.meta.url), 'utf-8');
  expect(source).not.toContain('.reconcile(');
  expect(source).not.toContain('writeRelationships');
  expect(source).not.toContain('provisionReleaseActionAuthorization');
  expect(source).toContain('AccessProjectionWriterLive');
  expect(source).toContain('.reconcileTenant({ scope })');
  // Pass one (every Tenant read and tested) decides before pass two writes anything, and the proof runs after the write.
  const passes = source.slice(source.indexOf('export const verifyReleaseAccessWith'));
  const check = passes.indexOf('input.checkTenant(');
  const refused = passes.indexOf('return yield* refusedBeforeWrite;');
  const reconcileAll = passes.indexOf('input.reconcileTenant');
  expect(check).toBeGreaterThan(-1);
  expect(refused).toBeGreaterThan(check);
  expect(reconcileAll).toBeGreaterThan(refused);
  const prove = source.slice(source.indexOf('export const reconcileAndProveTenant'));
  expect(prove.indexOf('verifyTenantProjection(')).toBeGreaterThan(prove.indexOf('yield* reconcile(tenantId)'));
});

it.effect('records the verification as a readable status file under the workspace', () =>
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
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect('records a refusal with its precise reason and remediation', () =>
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
      Schema.fromJsonString(Schema.Struct({ outcome: Schema.Literal('failed'), reason: Schema.String })),
    )(text);
    expect(status.outcome).toBe('failed');
    expect(status.reason).toContain(ACTIVE_TENANT);
    expect(text).toContain('canonical access bootstrap');
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it('requires a separately approved schema cutover, and never installs a schema itself', () => {
  // A live engine keeps whatever schema it was given (the deployment bootstrap file is read only when the
  // datastore is empty), so the release proves the schema instead of writing it.
  expect(SCHEMA_CUTOVER_REMEDIATION).toContain('separately approved');
  expect(SCHEMA_CUTOVER_REMEDIATION).toContain('datastore is empty');
  expect(gateSource).toContain('verifyReleaseSchema');
  expect(gateSource).not.toContain('writeSchema');
  expect(gateSource).not.toContain('writeRelationships');
  // The gate reads the schema at one revision and compares it natively; it never compares schema text.
  expect(gateSource).toContain('diffSchema');
  expect(gateSource).not.toContain('.reconcile(');
});
