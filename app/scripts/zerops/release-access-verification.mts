import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { TenantIdSchema } from '../../packages/core-runtime/src/access/ids.ts';
/**
 * Release step: canonical access readiness for every active Tenant, projected by this release and proven before the
 * release takes the authority.
 *
 * Authorization v2 owns the engine (`ADR-0030`, `app/docs/architecture/AUTHORIZATION.md`): PostgreSQL holds
 * intent, one Core writer projects it, and nothing else writes a relationship. The retired release step
 * derived legacy `action` edges from the composition and reconciled them for every active Tenant; that
 * mechanism no longer exists and has no import path.
 *
 * What a release must prove before it is published is that the Tenants it is about to serve carry canonical
 * authority: every active Tenant has its scopes, its owner membership and its people, and the engine projection
 * equals that intent as THIS release reads it. A release whose Core reads unchanged intent differently (a compiler
 * change) could never prove that against an engine the previous release projected, and the governed access release
 * that rewrites every Tenant runs only once this release serves (`authorization-catalog-publish.mts
 * --application-live`, #2249). So the step runs in two passes. Pass one only reads: for every active Tenant its owner,
 * scope and intent, the scope, owner and member tests, and its projection against this release's reading. Any refusal
 * there refuses the boot with every refused Tenant named, and nothing is written for any Tenant. Only when no Tenant
 * refuses does pass two reconcile the Tenants whose projection differs, through the one Core writer as the Tenant's
 * platform release actor, the writer and actor the governed release and the access fence sweep use: under the Tenant's
 * fence, idempotent, verified after its write. It writes tuples only; no catalog release, Novinky item or Role revision
 * (those stay after publication). Then each is proven equal from a fresh read. A Tenant whose projection already
 * equals intent is not written at all.
 *
 * A Tenant created by the retired demo tooling has no canonical intent at all; that is the lockout this gate
 * refuses before any write. The remediation names the canonical bootstrap, because the legacy SpiceDB scoped-role and
 * action-grant policy has no migration or import step (ADR-0030). A canonical Tenant that still differs after its
 * reconcile is refused with its own counts and its own remediation.
 */
import { NodeCrypto } from '@effect/platform-node';
import { v1 } from '@authzed/authzed-node';
import { and, eq } from 'drizzle-orm';
import {
  Array as EffectArray,
  Config,
  Console,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Order,
  Redacted,
  Result,
  Schedule,
  Schema,
} from 'effect';
import type { ConfigProvider } from 'effect';

import type { ProjectionDriftKind } from '../../packages/core-runtime/src/access/compiler/diff.ts';
import { AccessProjectionCompiler } from '../../packages/core-runtime/src/access/intent/projection-compiler.ts';
import {
  AccessProjectionWriter,
  AccessProjectionWriterLive,
  isFenceBusy,
} from '../../packages/core-runtime/src/access/intent/projection-writer.ts';
import type { TenantProjectionWrite } from '../../packages/core-runtime/src/access/intent/projection-writer.ts';
import type { AccessProjectionWriteError } from '../../packages/core-runtime/src/access/intent/projection-write-error.ts';
import { TenantIntentLoader } from '../../packages/core-runtime/src/access/intent/tenant-intent-loader.ts';
import { AccessWriteJournalStoreLive } from '../../packages/core-runtime/src/access/lifecycle/persistence/journal-store.ts';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../packages/core-runtime/src/db/database-identities.ts';
import { loadDatabaseConfig } from '../../packages/core-runtime/src/db/config.ts';
import { SHARED_RUNTIME_IDENTITY } from '../../packages/core-runtime/src/db/database-identity-manifest.ts';
import { tenantServesPeople } from '../../packages/core-runtime/src/auth/module-credentials.ts';
import { accessMemberships, tenants } from '../../packages/core-runtime/src/db/schema.ts';
import { ensureReleaseActor } from '../../packages/core-runtime/src/install/release-full-access.ts';
import { stageScopeOf } from '../../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import { parseSpiceDbConfig } from '../../packages/core-runtime/src/permissions/config.ts';
import type { SpiceDbConfigValue } from '../../packages/core-runtime/src/permissions/config.ts';
import { ONTOS_SPICEDB_SCHEMA } from '../../packages/core-runtime/src/permissions/schema.ts';
import { openSpiceDbGrpcRpc } from '../../packages/core-runtime/src/permissions/spicedb-grpc-rpc.ts';
import { ReleaseAccessRuntime } from './release-access-runtime.mts';

export class ReleaseAccessVerificationError extends Schema.TaggedError<ReleaseAccessVerificationError>()(
  'ReleaseAccessVerificationError',
  { reason: Schema.String, remediation: Schema.String, tenantId: Schema.optional(Schema.toEncoded(TenantIdSchema)) },
) {}

/** The canonical bootstrap a Tenant without v2 intent must be created through; it is the only remediation. */
export const RELEASE_ACCESS_BOOTSTRAP_REMEDIATION =
  'Create the Tenant through the canonical access bootstrap (locally `pnpm local:initialize`, on stage `apps/shell-super-app/scripts/bootstrap-stage-accounts.mts`) and assign its people through Roles and Assignments. The retired SpiceDB scoped-role and action-grant policy has no migration or import step (ADR-0030).';

/**
 * The engine schema a release needs is **not** installed by this host. SpiceDB reads a bootstrap file only
 * when its datastore is empty (`scripts/run-zerops-spicedb.sh` gates it on `namespace_config`), so an engine
 * that already holds data keeps whatever schema it was given. Bringing a live engine to the canonical v2
 * schema is therefore its own approved operation, done before a release that reads it.
 */
export const SCHEMA_CUTOVER_REMEDIATION =
  'Apply the canonical v2 schema to the live engine as a separately approved operation (`scripts/demo/reconcile-stage-service-grants.mts --apply`, or the SpiceDB operator) and re-run the release. The deployment bootstrap file is read only when the datastore is empty, so a live engine never picks the schema up on its own.';

const schemaRefusal = (reason: string): ReleaseAccessVerificationError =>
  new ReleaseAccessVerificationError({ reason, remediation: SCHEMA_CUTOVER_REMEDIATION });

/**
 * A canonical Tenant this release's Core writer reconciled and whose projection still differs from intent. Nothing
 * about the Tenant calls for a bootstrap; the counts by kind say which tuples the engine still lacks or holds extra.
 */
export const RELEASE_ACCESS_DRIFT_REMEDIATION =
  "The Tenant has canonical intent, so no bootstrap applies, and nothing was published. This release's Core writer reconciled it under its fence and verified that write, yet the proof that followed still found the engine apart from intent: another writer projected the Tenant in between (the release still serving reads intent with its own code whenever a person changes access in this Tenant), or the engine did not keep the write. Install again once nobody changes access in the Tenant; the boot reconciles it again. If the same counts return, report them with the Tenant id as a Core writer defect. Never edit the engine by hand and never re-bootstrap a canonical Tenant (ADR-0030).";

/** A canonical Tenant this release's Core could not project, read back or reconcile. */
export const RELEASE_ACCESS_PROJECTION_REMEDIATION =
  "The Tenant has canonical intent, so no bootstrap applies, and nothing was published. This release's Core could not project or reconcile it (the codes above): a plan code (`access_projection_write_plan_refused`, or a compiler code such as `access_projection_cell_outside_declaration`) means this release's compiler refuses the Tenant's intent as it stands, which only a repaired Role or a corrected compiler changes; `access_projection_write_fence_refused` means another writer held the Tenant's fence for the whole step; an unavailable code means PostgreSQL or SpiceDB did not answer. Install again once that cause is gone. Never edit the engine by hand and never re-bootstrap a canonical Tenant (ADR-0030).";

const refusal = (
  reason: string,
  tenantId?: string,
  remediation: string = RELEASE_ACCESS_BOOTSTRAP_REMEDIATION,
): ReleaseAccessVerificationError =>
  new ReleaseAccessVerificationError(
    tenantId === undefined ? { reason, remediation } : { reason, remediation, tenantId },
  );

export interface ReleaseAccessTenantInventory {
  readonly status: string;
  readonly tenantId: string;
}

export interface ReleaseAccessInventory {
  readonly tenants: readonly ReleaseAccessTenantInventory[];
}

export interface ReleaseAccessVerificationResult {
  /** The active Tenants this release reconciled before proving them: their projection differed from its reading. */
  readonly reconciled: number;
  /** The active Tenants the release is about to serve. */
  readonly tenants: number;
  /** Projected tuples the verification compared with intent, across every active Tenant. */
  readonly tuples: number;
  readonly verified: number;
}

/** What one Tenant's step did: the tuples it proved, and whether it reconciled the Tenant first. */
export interface ReleaseAccessTenantOutcome {
  readonly reconciled: boolean;
  readonly tuples: number;
}

/** What pass one read for one Tenant that passed its tests: its projection against this release's reading of intent. */
export interface ReleaseAccessTenantCheck {
  readonly tenantId: string;
  readonly verification: ReleaseAccessProjectionFacts;
}

/**
 * The intent facts a release gate reads. `TenantProjectionIntent` satisfies it structurally, so the gate can be
 * exercised over a fabricated intent without building a whole projection.
 */
export interface ReleaseAccessIntentFacts {
  readonly members: readonly unknown[];
  readonly owners: readonly unknown[];
  readonly scopes: readonly unknown[];
}

/**
 * One tuple the engine and intent disagree on, as far as a log may name it: the direction and the tuple's kind
 * (resource type, relation and subject type, all names of the engine schema), never an object id. `ProjectionDrift`
 * satisfies it structurally.
 */
export interface ReleaseAccessDriftFact {
  readonly kind: ProjectionDriftKind;
  readonly relationship: {
    readonly relation: string;
    readonly resourceType: string;
    readonly subject: { readonly objectType: string; readonly relation?: string };
  };
}

/** The verification facts a release gate reads. `ProjectionVerification` satisfies it structurally. */
export interface ReleaseAccessProjectionFacts {
  readonly drift: readonly ReleaseAccessDriftFact[];
  readonly ok: boolean;
  readonly tupleCount: number;
}

const SPICEDB_TIMEOUT_MILLISECONDS = 30_000;
const STEP_BUDGET = Duration.minutes(5);

/**
 * Stage only, against the fixed stage SpiceDB, as the canonical bootstrap requires. app-host passes the owner
 * secrets layered over the container environment, the same settings the owner processes receive.
 */
export const loadReleaseAccessConfiguration = (provider: ConfigProvider.ConfigProvider) =>
  Effect.gen(function* loadConfiguration() {
    const environment = yield* Config.all({
      SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
      SPICEDB_ENDPOINT: Config.schema(Schema.Literal('spicedb:50051'), 'SPICEDB_ENDPOINT'),
      SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
      ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: Config.schema(Schema.Literal('stage'), 'ULTRAMODERN_DEPLOYMENT_ENVIRONMENT'),
    })
      .parse(provider)
      .pipe(
        Effect.mapError(() =>
          refusal('Release access verification runs only on stage against the fixed stage SpiceDB'),
        ),
      );
    return yield* parseSpiceDbConfig({
      ...environment,
      SPICEDB_PRESHARED_KEY: Redacted.value(environment.SPICEDB_PRESHARED_KEY),
    }).pipe(Effect.mapError(() => refusal('The stage SpiceDB configuration is invalid; values withheld')));
  });

/** Every Tenant the release will serve: active only, because a suspended Tenant's authority is intent the runtime subtracts. */
export const readReleaseAccessInventory = Effect.gen(function* readInventory() {
  const database = yield* CoreDatabase;
  const rows = yield* database.executor
    .select({ status: tenants.status, tenantId: tenants.tenantId })
    .from(tenants)
    .pipe(Effect.mapError(() => refusal('The active Tenants could not be read for release verification')));
  return { tenants: rows } satisfies ReleaseAccessInventory;
});

/**
 * One Tenant's canonical authority as intent, decided before anything is written for it. A Tenant whose intent
 * carries no scope, no owner or no member was never bootstrapped by v2 — the legacy tooling wrote its rights
 * straight into the engine — so the release refuses instead of projecting or publishing a release that answers
 * nobody.
 */
export const verifyTenantAccessIntent = (input: {
  readonly intent: ReleaseAccessIntentFacts;
  readonly tenantId: string;
}): ReleaseAccessVerificationError | undefined => {
  if (input.intent.scopes.length === 0) {
    return refusal(
      `Active Tenant ${input.tenantId} has no canonical access scope; the release would serve it with no authority`,
      input.tenantId,
    );
  }
  if (input.intent.owners.length === 0 || input.intent.members.length === 0) {
    return refusal(
      `Active Tenant ${input.tenantId} has no canonical owner membership; the release would serve it with no administrator`,
      input.tenantId,
    );
  }
  return undefined;
};

/** A tuple's kind as the engine schema names it: `resource#relation@subject` or `resource#relation@subject#relation`. */
const tupleKindOf = ({ relationship }: ReleaseAccessDriftFact): string => {
  const { relation, resourceType, subject } = relationship;
  const subjectKind = subject.relation === undefined ? subject.objectType : `${subject.objectType}#${subject.relation}`;
  return `${resourceType}#${relation}@${subjectKind}`;
};

/** The tuples of one direction counted by kind, most first, then by name: `3 (a#b@c 2, d#e@f 1)`. */
const countedByKind = (drift: readonly ReleaseAccessDriftFact[]): string => {
  const counts = new Map<string, number>();
  for (const fact of drift) {
    counts.set(tupleKindOf(fact), (counts.get(tupleKindOf(fact)) ?? 0) + 1);
  }
  const kinds = [...counts]
    .toSorted(([leftKind, left], [rightKind, right]) => right - left || leftKind.localeCompare(rightKind))
    .map(([kind, count]) => `${kind} ${String(count)}`);
  return `${String(drift.length)} (${kinds.join(', ')})`;
};

/**
 * Where an engine and intent differ, by direction and tuple kind, with no object id: the engine LACKS a tuple intent
 * asks for (`missing`), holds one EXTRA that intent does not ask for (`unexpected`), or holds one with OTHER CONTENT
 * (a caveat or an expiry, `stale`). An empty direction is left out.
 */
export const projectionDriftSummary = (drift: readonly ReleaseAccessDriftFact[]): string => {
  const directions: readonly (readonly [ProjectionDriftKind, string])[] = [
    ['missing', 'lacks'],
    ['unexpected', 'holds extra'],
    ['stale', 'holds with other content'],
  ];
  return directions
    .flatMap(([kind, label]) => {
      const ofKind = drift.filter((fact) => fact.kind === kind);
      return ofKind.length === 0 ? [] : [`${label} ${countedByKind(ofKind)}`];
    })
    .join('; ');
};

/**
 * One canonical Tenant's projection after this release's reconcile. Still apart from intent, it refuses the release
 * with the counts by direction and kind, and with the remediation of a canonical Tenant, never the bootstrap one.
 */
export const verifyTenantProjection = (input: {
  readonly tenantId: string;
  readonly verification: ReleaseAccessProjectionFacts;
}): ReleaseAccessVerificationError | undefined =>
  input.verification.ok
    ? undefined
    : refusal(
        `Active Tenant ${input.tenantId} still projects ${String(input.verification.drift.length)} tuple(s) that differ from its intent after this release reconciled it; the engine ${projectionDriftSummary(input.verification.drift)}`,
        input.tenantId,
        RELEASE_ACCESS_DRIFT_REMEDIATION,
      );

/** The Tenant's canonical owner: the one management relation the bootstrap writes before any assignment. */
export const readTenantOwner = (tenantId: string) =>
  Effect.gen(function* readOwner() {
    const database = yield* CoreDatabase;
    const rows = yield* database.executor
      .select({ principalId: accessMemberships.principalId })
      .from(accessMemberships)
      .where(
        and(
          eq(accessMemberships.tenantId, tenantId),
          eq(accessMemberships.kind, 'owner'),
          eq(accessMemberships.status, 'active'),
        ),
      )
      .pipe(
        Effect.mapError(() =>
          refusal(`The canonical owner membership of Tenant ${tenantId} could not be read`, tenantId),
        ),
      );
    return rows[0]?.principalId ?? undefined;
  });

/**
 * The live engine must serve the canonical v2 schema before a release reads it. The check is read-only
 * (`ReadSchema` + `DiffSchema` at one revision) and never writes a schema: a release that found a stale engine
 * stops with the separately-approved schema cutover named, instead of publishing against a graph it cannot read.
 */
export const verifyReleaseSchema = (configuration: SpiceDbConfigValue) =>
  Effect.gen(function* verifySchema() {
    const rpc = yield* Effect.acquireRelease(
      Effect.try({
        catch: () => schemaRefusal('The live SpiceDB schema could not be read for release verification'),
        try: () => openSpiceDbGrpcRpc(configuration, SPICEDB_TIMEOUT_MILLISECONDS),
      }),
      (client) => Effect.sync(() => client.close()),
    );
    const live = yield* rpc
      .readSchema(v1.ReadSchemaRequest.create({}))
      .pipe(Effect.mapError(() => schemaRefusal('The live SpiceDB schema could not be read for release verification')));
    if (live.readAt === undefined || live.readAt.token.length === 0) {
      return yield* schemaRefusal('The live SpiceDB schema has no verifiable read revision');
    }
    const diff = yield* rpc
      .diffSchema(
        v1.DiffSchemaRequest.create({
          comparisonSchema: ONTOS_SPICEDB_SCHEMA,
          consistency: { requirement: { atExactSnapshot: live.readAt, oneofKind: 'atExactSnapshot' } },
        }),
      )
      .pipe(
        Effect.mapError(() => schemaRefusal('The live SpiceDB schema could not be compared with the canonical one')),
      );
    if (diff.diffs.length > 0) {
      return yield* schemaRefusal(
        `The live SpiceDB schema differs from the canonical v2 schema in ${String(diff.diffs.length)} place(s); the release would read an engine it does not match`,
      );
    }
    return yield* Effect.void;
  });

/** Runs one pass over the given Tenants, two at a time, and decides every one: a refusal never cuts off another step. */
const decideEach = <Value, Outcome, Requirements>(
  items: readonly Value[],
  step: (item: Value) => Effect.Effect<Outcome, ReleaseAccessVerificationError, Requirements>,
) =>
  Effect.forEach(items, (item) => Effect.result(step(item)), { concurrency: 2 }).pipe(
    Effect.map((decided) => ({
      passed: decided.flatMap((outcome) => (Result.isSuccess(outcome) ? [outcome.success] : [])),
      refused: decided.flatMap((outcome) => (Result.isFailure(outcome) ? [outcome.failure] : [])),
    })),
  );

/** One refusal naming every refused Tenant's reason and each distinct remediation, so one boot names all of them. */
const refusalOfAll = (
  refused: readonly ReleaseAccessVerificationError[],
): ReleaseAccessVerificationError | undefined => {
  const [first] = refused;
  return first === undefined
    ? undefined
    : refusal(
        refused.map(({ reason }) => reason).join(' | '),
        first.tenantId,
        [...new Set(refused.map(({ remediation }) => remediation))].join(' '),
      );
};

/** `2 <label> (<id>, <id>)`, or `0 <label>`: a count of Tenants and their ids, nothing else. */
const countedTenants = (items: readonly { readonly tenantId?: string | undefined }[], label: string): string => {
  const ids = items.flatMap(({ tenantId }) => (tenantId === undefined ? [] : [tenantId]));
  return ids.length === 0 ? `${String(items.length)} ${label}` : `${String(items.length)} ${label} (${ids.join(', ')})`;
};

/**
 * Proves every active Tenant in two passes. Pass one only reads (`checkTenant`: owner, scope, intent, the scope, owner
 * and member tests, the projection against this release's reading), two Tenants at a time, and decides every Tenant;
 * if any refuses, the release is refused with every refused Tenant's reason and NOTHING is written for any Tenant.
 * Only then does pass two reconcile and prove the Tenants that differ (`reconcileTenant`), two at a time, again deciding
 * every one: a reconcile is never cut off while it holds its Tenant's fence.
 */
export const verifyReleaseAccessWith = <Requirements,>(input: {
  readonly checkTenant: (
    tenantId: string,
  ) => Effect.Effect<ReleaseAccessTenantCheck, ReleaseAccessVerificationError, Requirements>;
  readonly inventory: ReleaseAccessInventory;
  readonly reconcileTenant: (
    check: ReleaseAccessTenantCheck,
  ) => Effect.Effect<ReleaseAccessTenantOutcome, ReleaseAccessVerificationError, Requirements>;
}) =>
  Effect.gen(function* verifyAllTenants() {
    // The platform tenant serves no person (`tenantServesPeople`): no owner, scope or Role to prove.
    const active = EffectArray.sortWith(
      input.inventory.tenants.filter(({ status, tenantId }) => status === 'active' && tenantServesPeople(tenantId)),
      ({ tenantId }) => tenantId,
      Order.String,
    );
    const checked = yield* decideEach(active, ({ tenantId }) => input.checkTenant(tenantId));
    const differing = checked.passed.filter(({ verification }) => !verification.ok);
    const refusedBeforeWrite = refusalOfAll(checked.refused);
    if (refusedBeforeWrite !== undefined) {
      yield* Console.log(
        `[release-access] refused before any write: ${countedTenants(checked.refused, 'Tenant(s) refused')}; ${countedTenants(differing, 'differing Tenant(s) left unreconciled')}`,
      );
      return yield* refusedBeforeWrite;
    }
    const reconciled = yield* decideEach(differing, input.reconcileTenant);
    const refusedAfterWrite = refusalOfAll(reconciled.refused);
    if (refusedAfterWrite !== undefined) {
      return yield* refusedAfterWrite;
    }
    const equal = checked.passed.filter(({ verification }) => verification.ok);
    return {
      reconciled: reconciled.passed.length,
      tenants: active.length,
      tuples:
        equal.reduce((total, { verification }) => total + verification.tupleCount, 0) +
        reconciled.passed.reduce((total, { tuples }) => total + tuples, 0),
      verified: equal.length + reconciled.passed.length,
    } satisfies ReleaseAccessVerificationResult;
  });

/** The distinct failure codes of a refused projection, each with its engine status where the engine answered. */
const projectionFailureCodes = (failures: readonly { readonly code: string; readonly grpcStatus?: string }[]) =>
  [...new Set(failures.map(({ code, grpcStatus }) => [code, grpcStatus ?? ''].join(' ').trim()))].join(', ');

/** Brings one Tenant's projection to this release's reading of its intent, through the one Core writer. */
export type ReleaseAccessReconcile = (
  tenantId: string,
) => Effect.Effect<Pick<TenantProjectionWrite, 'deletions' | 'touches'>, ReleaseAccessVerificationError>;

/** The part of the projection compiler this step reads with: `AccessProjectionCompiler` satisfies it. */
export interface ReleaseAccessProjectionEngine<Intent> {
  readonly verify: (input: {
    readonly tenants: readonly Intent[];
  }) => Effect.Effect<ReleaseAccessProjectionFacts, readonly { readonly code: string; readonly grpcStatus?: string }[]>;
}

/** A Tenant's intent as read, refused when the scope, owner or member test fails. */
const properIntent = <Intent extends ReleaseAccessIntentFacts, Requirements>(
  readIntent: Effect.Effect<Intent, ReleaseAccessVerificationError, Requirements>,
  tenantId: string,
) =>
  readIntent.pipe(
    Effect.flatMap((intent) => {
      const improper = verifyTenantAccessIntent({ intent, tenantId });
      return improper === undefined ? Effect.succeed(intent) : Effect.fail(improper);
    }),
  );

/** One Tenant's projection against this release's reading of the given intent. */
const projectionAgainst = <Intent,>(engine: ReleaseAccessProjectionEngine<Intent>, intent: Intent, tenantId: string) =>
  engine.verify({ tenants: [intent] }).pipe(
    // The codes are code-authored literals; the reasons can name records, so they stay out of the refusal.
    Effect.mapError((failures) =>
      refusal(
        `The SpiceDB projection of Tenant ${tenantId} could not be verified (${projectionFailureCodes(failures)})`,
        tenantId,
        RELEASE_ACCESS_PROJECTION_REMEDIATION,
      ),
    ),
  );

/**
 * Pass one for one Tenant, read-only: the scope, owner and member tests, then its projection against this release's
 * reading of intent. A projection that differs is logged by direction and kind; nothing is written here.
 */
export const checkTenantAccess = <Intent extends ReleaseAccessIntentFacts, Requirements>(input: {
  readonly engine: ReleaseAccessProjectionEngine<Intent>;
  readonly readIntent: Effect.Effect<Intent, ReleaseAccessVerificationError, Requirements>;
  readonly tenantId: string;
}) =>
  Effect.gen(function* checkTenant() {
    const { engine, tenantId } = input;
    const verification = yield* projectionAgainst(engine, yield* properIntent(input.readIntent, tenantId), tenantId);
    if (!verification.ok) {
      yield* Console.log(
        `[release-access] tenant ${tenantId}: the engine ${projectionDriftSummary(verification.drift)} against this release's reading of its intent`,
      );
    }
    return { tenantId, verification } satisfies ReleaseAccessTenantCheck;
  });

/**
 * Pass two for one Tenant pass one found differing: reconciled through the Core writer, then proven again from a fresh
 * read of intent (the scope, owner and member tests included). A Tenant this release still cannot prove equal refuses
 * the release with its counts.
 */
export const reconcileAndProveTenant = <Intent extends ReleaseAccessIntentFacts, Requirements>(input: {
  readonly engine: ReleaseAccessProjectionEngine<Intent>;
  readonly readIntent: Effect.Effect<Intent, ReleaseAccessVerificationError, Requirements>;
  readonly reconcile: ReleaseAccessReconcile;
  readonly tenantId: string;
}) =>
  Effect.gen(function* reconcileAndProve() {
    const { engine, reconcile, tenantId } = input;
    yield* Console.log(
      `[release-access] tenant ${tenantId}: no Tenant refused; reconciling it through the Core writer as its release actor`,
    );
    const written = yield* reconcile(tenantId);
    yield* Console.log(
      `[release-access] tenant ${tenantId}: reconciled and verified by the Core writer (${String(written.touches)} tuple(s) written, ${String(written.deletions)} deleted)`,
    );
    const verification = yield* projectionAgainst(engine, yield* properIntent(input.readIntent, tenantId), tenantId);
    const problem = verifyTenantProjection({ tenantId, verification });
    if (problem !== undefined) {
      return yield* problem;
    }
    return { reconciled: true, tuples: verification.tupleCount } satisfies ReleaseAccessTenantOutcome;
  });

/** One Tenant's intent read: its canonical owner and the scope intent is read in, both read fresh on every call. */
const tenantIntentRead = (tenantId: string, loader: (typeof TenantIntentLoader)['Service']) =>
  Effect.gen(function* readTenantIntent() {
    const owner = yield* readTenantOwner(tenantId);
    if (owner === undefined) {
      return yield* refusal(
        `Active Tenant ${tenantId} has no canonical owner membership; the release would serve it with no administrator`,
        tenantId,
      );
    }
    const scope = yield* stageScopeOf({ principalId: owner, tenantId }).pipe(
      Effect.mapError(() => refusal(`The verification scope of Tenant ${tenantId} is invalid`, tenantId)),
    );
    return yield* loader
      .loadProjection(scope)
      .pipe(Effect.mapError(() => refusal(`The access intent of Tenant ${tenantId} could not be read`, tenantId)));
  });

/**
 * One Tenant reconciled through the one Core writer as the Tenant's platform release actor, the actor the governed
 * access release (`release-full-access.ts`) and the access fence sweep act as: a `system` principal of the Tenant,
 * never a person, created once and revalidated here. It runs on the step's runtime database (`verifyReleaseAccess`).
 */
const reconcileAsReleaseActor = (tenantId: string) =>
  Effect.gen(function* reconcileAsReleaseActorEffect() {
    const scope = yield* ensureReleaseActor(tenantId).pipe(
      Effect.mapError((problem: { readonly _tag: string }) =>
        refusal(
          `The release actor of Tenant ${tenantId} could not be ensured (${problem._tag})`,
          tenantId,
          RELEASE_ACCESS_PROJECTION_REMEDIATION,
        ),
      ),
    );
    const writer = yield* AccessProjectionWriter;
    return yield* writer
      .reconcileTenant({ scope })
      .pipe(
        Effect.mapError((problem: AccessProjectionWriteError) =>
          refusal(
            `This release's Core writer could not reconcile Tenant ${tenantId} (${problem.code}${isFenceBusy(problem) ? ': another writer is projecting it' : ''})`,
            tenantId,
            RELEASE_ACCESS_PROJECTION_REMEDIATION,
          ),
        ),
      );
  });

/** The scoped reader must connect as the enrolled runtime role, never the publication administrator. */
export const loadReleaseAccessDatabaseConfiguration = (provider: ConfigProvider.ConfigProvider) =>
  Config.Redacted('DATABASE_URL')
    .parse(provider)
    .pipe(
      Effect.flatMap((url) =>
        loadDatabaseConfig({
          environment: { DATABASE_URL: Redacted.value(url) },
          envPath: '/dev/null',
          identity: SHARED_RUNTIME_IDENTITY,
        }),
      ),
      Effect.mapError(() =>
        refusal('Release access verification requires the configured shared runtime database identity'),
      ),
    );

/**
 * The engine transport, the scoped runtime reader and the Core writer belong to this step; the writer journals and
 * fences on the runtime database, never the administrator's. Inventory and owner discovery still use the publication
 * administrator. The whole step (both passes) retries twice (a Tenant another writer held, or an engine that did not
 * answer); a final refusal prevents publication. Nothing is written unless every active Tenant passed pass one.
 */
export const verifyReleaseAccess = (provider: ConfigProvider.ConfigProvider) =>
  Effect.gen(function* verifyRelease() {
    const configuration = yield* loadReleaseAccessConfiguration(provider);
    // The engine must already serve the canonical v2 schema. This host never installs it: a live engine
    // keeps whatever schema it was given, so the schema cutover is its own approved operation (see
    // `SCHEMA_CUTOVER_REMEDIATION`). Proving it here stops a release that would read a stale graph, before any write.
    yield* verifyReleaseSchema(configuration);
    const inventory = yield* readReleaseAccessInventory;
    const transport = yield* Effect.acquireRelease(
      Effect.sync(() => makeAccessProjectionTransport(configuration, SPICEDB_TIMEOUT_MILLISECONDS)),
      (engine) => Effect.sync(() => engine.close()),
    );
    const engine = makeAccessProjectionCompiler(transport);
    const runtime = yield* ReleaseAccessRuntime;
    // The writer's own graph, as the Outbox host's access fence sweep builds it: this step's engine, the runtime reader
    // and the runtime database (never the administrator's, which a scoped write refuses), with the root's enrollment.
    const owned = Layer.mergeAll(
      Layer.succeed(CoreDatabase, runtime.database),
      Layer.succeed(DatabaseIdentityEnrollmentContext, yield* DatabaseIdentityEnrollmentContext),
    );
    const writerContext = yield* Layer.build(
      AccessProjectionWriterLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(AccessProjectionCompiler, engine),
            Layer.succeed(TenantIntentLoader, runtime.loader),
            AccessWriteJournalStoreLive,
            NodeCrypto.layerSecureRandom,
          ),
        ),
        Layer.provideMerge(owned),
      ),
    );
    const reconcile: ReleaseAccessReconcile = (tenantId) =>
      reconcileAsReleaseActor(tenantId).pipe(Effect.provideContext(writerContext));
    return yield* verifyReleaseAccessWith({
      checkTenant: (tenantId) =>
        checkTenantAccess({ engine, readIntent: tenantIntentRead(tenantId, runtime.loader), tenantId }),
      inventory,
      reconcileTenant: ({ tenantId }) =>
        reconcileAndProveTenant({
          engine,
          readIntent: tenantIntentRead(tenantId, runtime.loader),
          reconcile,
          tenantId,
        }),
    }).pipe(Effect.retry({ schedule: Schedule.spaced(Duration.seconds(5)), times: 2 }));
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: STEP_BUDGET,
      orElse: () => Effect.fail(refusal('Release access verification exceeded its time budget')),
    }),
  );

/** Under the deployed workspace, readable for the container's whole life, so the result never races the log window. */
export const RELEASE_ACCESS_VERIFICATION_STATUS_FILE = '.zerops/runtime/release-access-verification.json';

const ReleaseAccessVerificationStatusSchema = Schema.Struct({
  finishedAt: Schema.DateTimeUtcFromString,
  outcome: Schema.Literals(['verified', 'failed']),
  reason: Schema.optional(Schema.String),
  reconciled: Schema.optional(Schema.Number),
  remediation: Schema.optional(Schema.String),
  revision: Schema.String,
  tenants: Schema.optional(Schema.Number),
  tuples: Schema.optional(Schema.Number),
  verified: Schema.optional(Schema.Number),
});
export type ReleaseAccessVerificationStatus = typeof ReleaseAccessVerificationStatusSchema.Type;

/** Counts, revision and sanitized reason only. A write failure is logged and never changes the release outcome. */
export const recordReleaseAccessVerification = (workspace: string, status: ReleaseAccessVerificationStatus) =>
  Effect.gen(function* recordStatus() {
    const fs = yield* FileSystem.FileSystem;
    const directory = `${workspace}/.zerops/runtime`;
    yield* fs.makeDirectory(directory, { recursive: true });
    const text = yield* Schema.encodeEffect(Schema.fromJsonString(ReleaseAccessVerificationStatusSchema))(status);
    yield* fs.writeFileString(`${workspace}/${RELEASE_ACCESS_VERIFICATION_STATUS_FILE}`, `${text}\n`);
  }).pipe(
    Effect.tapError(() =>
      Console.error(
        `[app-host] release access verification status ${RELEASE_ACCESS_VERIFICATION_STATUS_FILE} not written`,
      ),
    ),
    Effect.ignore,
  );

/** The proof of one verified release, tied to the composition revision it judged. */
export const releaseAccessVerificationStatus = (
  revision: string,
  result: ReleaseAccessVerificationResult,
): Omit<ReleaseAccessVerificationStatus, 'finishedAt'> => ({
  outcome: 'verified',
  reconciled: result.reconciled,
  revision,
  tenants: result.tenants,
  tuples: result.tuples,
  verified: result.verified,
});

/** The refusal of one failed release, tied to the composition revision it judged. */
export const releaseAccessVerificationFailure = (
  revision: string,
  problem: ReleaseAccessVerificationError,
): Omit<ReleaseAccessVerificationStatus, 'finishedAt'> => ({
  outcome: 'failed',
  reason: problem.reason,
  remediation: problem.remediation,
  revision,
});
