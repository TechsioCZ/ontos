import {
  DATABASE_POOLS,
  defineDatabaseIdentityEnrollment,
  TrustedPrincipalContextSchema,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { makeCoreDatabase } from '@app/core-runtime/db/client';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { DateTime, Effect, Predicate, Schema } from 'effect';
import { Digest } from 'effect/crypto';

import { stagingOver } from '../../src/lifecycle/staging.ts';
import type { BuiltCandidate } from '../../src/lifecycle/staging.ts';
import { switchingOver } from '../../src/lifecycle/switching.ts';
import { traceOver } from '../../src/lifecycle/trace.ts';
import { withdrawalOver } from '../../src/lifecycle/withdrawal.ts';
import { schemaWorld, uuid } from './schema-world.fixture.ts';
import type { SeededTarget } from './schema-world.fixture.ts';

/*
 * The lifecycle services against a real PostgreSQL world: the schema world's scratch database, the runtime role, and
 * Core's own scoped-transaction installer, so row-level security and the executor are the production ones. Every
 * program of `inTenant` is one transaction with the Tenant installed; an error rolls it back as Core does.
 */

const principalId = '00000000-0000-4000-8000-0000000000d6';

/** The operational scope the world installs for a Tenant: one trusted principal and a correlation id. */
export const scopeFor = (tenantId: string) =>
  Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authContextRef: 'job:channel-publication-lifecycle-tests:run:1',
    authMethod: 'system',
    principalId,
    tenantId,
  }).pipe(
    Effect.map((principal) => ({ ...principal, correlationId: 'channel-publication-lifecycle-tests' })),
    Effect.orDie,
  );

const databaseUrl = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
};

const Database = Schema.Struct({ name: Schema.String });

/** The four lifecycle services of one Tenant transaction. */
const lifecycleServices = (transaction: ScopedTransactionExecutor) => ({
  staging: stagingOver(transaction),
  switching: switchingOver(transaction),
  trace: traceOver(transaction),
  withdrawal: withdrawalOver(transaction),
});

/** The lifecycle world over a schema world, whichever database that one is on. */
export const lifecycleWorldOver = Effect.fn('LifecycleTest.worldOver')(function* lifecycleWorldOver(
  world: Effect.Success<typeof schemaWorld>,
) {
  const [database] = yield* world.select(Database, 'SELECT current_database() AS name');
  const connections = yield* loadDatabaseConnectionPair();
  const core = yield* makeCoreDatabase(
    {
      connectionString: databaseUrl(connections.runtime.connectionString, database?.name ?? ''),
      expectedRole: connections.runtime.expectedRole,
    },
    DATABASE_POOLS.ownerRequest,
  );
  const inTenant = <Value, Failure, Requirements>(
    tenantId: string,
    program: (transaction: ScopedTransactionExecutor) => Effect.Effect<Value, Failure, Requirements>,
  ) =>
    core.executor.transaction(
      Effect.fn('LifecycleTest.inTenant')(function* inTenantTransaction(raw) {
        return yield* program(
          yield* installOperationalScope(raw, yield* scopeFor(tenantId), defineDatabaseIdentityEnrollment([])),
        );
      }),
    );
  return {
    ...world,
    inTenant,
    services: lifecycleServices,
  };
});

export const makeLifecycleWorld = schemaWorld.pipe(Effect.flatMap(lifecycleWorldOver));

export type LifecycleWorld = Effect.Success<typeof makeLifecycleWorld>;

/** A candidate artifact with its digest computed from its bytes, as a builder states it. */
export const artifactOf = Effect.fn('LifecycleTest.artifact')(function* artifact(
  name: string,
  kind: 'FEED' | 'SITEMAP_INDEX' | 'SITEMAP_PART',
  bytes: Uint8Array,
) {
  const digest = yield* Digest.Digest;
  return {
    bytes,
    contentType: 'application/xml; charset=utf-8' as const,
    kind,
    name,
    sha256: yield* digest.digestHex(Digest.sha256, bytes),
  };
});

export const textBytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** The owner's statement that the traversal was the whole set, as a builder returns it. */
const completeEvidence = Effect.fn('LifecycleTest.completeEvidence')(function* completeEvidence(
  validUntil?: DateTime.Utc,
) {
  const evidence = {
    contractVersion: 'test-v1',
    observedAt: yield* DateTime.now,
    owner: 'CATALOG' as const,
    reference: `test-evidence-${yield* uuid}`,
  };
  return validUntil === undefined ? evidence : { ...evidence, validUntil };
});

/** An owner statement as a builder attaches it to a stop that proves something, for example an empty set. */
export const ownerEvidenceOf = Effect.fn('LifecycleTest.ownerEvidence')(function* ownerEvidence(reference: string) {
  return {
    contractVersion: 'test-v1',
    observedAt: yield* DateTime.now,
    owner: 'ASSORTMENT' as const,
    reference,
  };
});

const decoder = new TextDecoder();
const LOC = /<loc>(?<address>[^<]*)<\/loc>/gu;

/** The addresses an artifact's bytes list, as a builder that wrote them would state them. */
const locsOf = (artifact: BuiltCandidate['artifacts'][number]): readonly string[] =>
  [...decoder.decode(artifact.bytes).matchAll(LOC)].flatMap(({ groups }) => groups?.['address'] ?? []);

/**
 * A built candidate: a primary document and any sitemap parts, complete by the owner's statement. The addresses it states
 * are the ones its documents list, unless a test names them (a hidden alias is a document that lists one more).
 */
export const builtOf = Effect.fn('LifecycleTest.built')(function* built(
  artifacts: BuiltCandidate['artifacts'],
  options: {
    readonly complete?: boolean;
    readonly listedAddresses?: readonly string[];
    readonly partAddresses?: readonly string[];
    readonly validUntil?: DateTime.Utc;
  } = {},
) {
  const evidence = yield* completeEvidence(options.validUntil);
  const partAddresses =
    options.partAddresses ??
    artifacts.filter(({ kind }) => kind === 'SITEMAP_INDEX').flatMap((artifact) => locsOf(artifact));
  return {
    _tag: 'Built',
    artifacts,
    completeness: options.complete === false ? { _tag: 'SetNotEstablished' } : { _tag: 'SetComplete', evidence },
    evidence: [evidence],
    itemCount: 1,
    listedAddresses:
      options.listedAddresses ??
      artifacts.filter(({ kind }) => kind !== 'SITEMAP_INDEX').flatMap((artifact) => locsOf(artifact)),
    partAddresses,
  } satisfies BuiltCandidate;
});

/** Starts an attempt through the owner connection (the lease is the worker's concern) and returns its handle. */
export const startedAttempt = Effect.fn('LifecycleTest.attempt')(function* attempt(
  world: LifecycleWorld,
  target: SeededTarget,
) {
  const basis = yield* world.startAttempt(target);
  return { attemptId: basis.attemptId, basis, fencingToken: 1 };
});

/** One part of a sitemap candidate: its address name and its text. */
export interface PartSpec {
  readonly name: string;
  readonly text: string;
}

/**
 * A sitemap part the public gate admits: one address on the target's own host, named by the marker so two parts differ,
 * and white space (which a frame element may hold) to the size a test needs to cut the stored artifact into chunks.
 */
export const partText = (target: SeededTarget, marker: string, padding = 0): string =>
  `<urlset><url><loc>https://${target.targetId}.obchod.cz/${marker}</loc></url>${' '.repeat(padding)}</urlset>`;

const PART_BASE = 'https://shop.example/sitemaps/';
const entryOf = (name: string, lastmod: string): string =>
  [
    '<sitemap><loc>',
    PART_BASE,
    name,
    '</loc>',
    lastmod === '' ? '' : `<lastmod>${lastmod}</lastmod>`,
    '</sitemap>',
  ].join('');

/**
 * A sitemap index that lists the named parts, as the lifecycle requires of every index it stages. `lastmod` is the text
 * of each entry's `lastmod` (a frame element holds no text of its own, so a test that needs multi-byte text puts it there).
 */
export const indexListing = (names: readonly string[], lastmod = ''): string =>
  ['<sitemapindex>', ...names.map((name) => entryOf(name, lastmod)), '</sitemapindex>'].join('');

/**
 * Stages and issues one sitemap revision for a target: an index document and any parts, each cut into stored chunks.
 * Returns the revision, so a test can replace or withdraw it afterwards.
 */
export const publishSitemap = Effect.fn('LifecycleTest.publishSitemap')(function* publishSitemap(
  world: LifecycleWorld,
  target: SeededTarget,
  options: { readonly index?: string; readonly parts?: readonly PartSpec[]; readonly validUntil?: DateTime.Utc } = {},
) {
  const attempt = yield* startedAttempt(world, target);
  const index = yield* artifactOf(
    'sitemap.xml',
    'SITEMAP_INDEX',
    textBytes(options.index ?? indexListing((options.parts ?? []).map(({ name }) => name))),
  );
  const parts = yield* Effect.all(
    (options.parts ?? []).map(({ name, text }) => artifactOf(name, 'SITEMAP_PART', textBytes(text))),
    { concurrency: 1 },
  );
  const outcome = yield* builtOf(
    [index, ...parts],
    options.validUntil === undefined ? {} : { validUntil: options.validUntil },
  );
  const staged = yield* world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).staging.stage({
      attemptId: attempt.attemptId,
      contextVerified: true,
      fencingToken: attempt.fencingToken,
      outcome,
    }),
  );
  if (Predicate.isTagged(staged, 'NotStaged')) {
    return yield* Effect.die(`Expected a staged candidate, got ${staged.reason}`);
  }
  const { revisionId } = staged;
  const previous = yield* world.select(
    Schema.Struct({ revision_id: Schema.String }),
    `SELECT revision_id::text FROM "channel_publication".published_revision WHERE tenant_id = $1 AND target_id = $2`,
    [target.tenantId, target.targetId],
  );
  yield* world.inTenant(target.tenantId, (transaction) =>
    world.services(transaction).switching.issue({ expectedPrevious: previous[0]?.revision_id, revisionId }),
  );
  return { artifacts: staged.artifacts, revisionId };
});
