import { findPostgresFailure } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { PublicationOutput } from '../../src/domain/outputs.ts';
import { scratchDatabase } from './scratch-database.fixture.ts';
import type { scratchDatabaseWith } from './scratch-database.fixture.ts';

/*
 * A real PostgreSQL world for the schema tests, in a scratch database of its own that the test's scope drops. The admin
 * client is the migration owner, a superuser in this environment: it writes the test data and is still bound by every
 * trigger and constraint, but it is exempt from row-level security. Everything that proves Tenant isolation, a privilege
 * or the public path therefore runs as the runtime role, and so does every publication.
 */

const S = '"channel_publication"';
export const uuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const hexKey = Effect.all([uuid, uuid]).pipe(Effect.map(([a, b]) => `${a}${b}`.replaceAll('-', '').slice(0, 48)));

export interface SeededTarget {
  readonly output: PublicationOutput;
  readonly publicKey: string;
  readonly targetId: string;
  readonly tenantId: string;
}

/** The code and constraint a PostgreSQL refusal carries, so a test asserts the SQLSTATE and not just "it failed". */
export const refusalOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((failure) =>
      Option.match(findPostgresFailure(failure), {
        onNone: () => ({ code: 'not-postgres', constraint: null }),
        onSome: ({ code, constraint }) => ({ code, constraint }),
      }),
    ),
  );

/** Counters are cast to int in SQL: the driver would return a bigint column as a JavaScript bigint. */
const BigNumber = Schema.Number;
export const Count = Schema.Struct({ n: Schema.Number });
const TargetBasis = Schema.Struct({
  activation_epoch: Schema.Number,
  current_configuration_version: Schema.Number,
  generation_sequence: BigNumber,
  invalidation_sequence: BigNumber,
});
export const TenantRow = Schema.Struct({ tenant_id: Schema.String });
export const SequenceRow = Schema.Struct({ invalidation_sequence: BigNumber });
const IdRow = Schema.Struct({ id: Schema.String });

/** Rows decoded by the schema the test names, so a column is never read as `any`. */
const decodeRows = <Row extends Schema.Decoder<unknown>>(schema: Row) =>
  Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(schema)));

type ScratchDatabase = Effect.Success<ReturnType<typeof scratchDatabaseWith>>;

/** The world's helpers over a scratch database the caller made, such as one migrated by a role that is not a superuser. */
export const schemaWorldOver = ({ admin, runtime }: ScratchDatabase) => {
  const run = (statement: string, params: readonly unknown[] = []) => admin.unsafe(statement, params);
  const select = <Row extends Schema.Decoder<unknown>>(
    schema: Row,
    statement: string,
    params: readonly unknown[] = [],
  ) => run(statement, params).pipe(decodeRows(schema));

  /** A runtime-role transaction with the Tenant scope installed, as a request's scoped transaction does. */
  const asTenant = <A, E, R>(tenantId: string, effect: Effect.Effect<A, E, R>) =>
    runtime.withTransaction(
      Effect.flatMap(runtime.unsafe(`select set_config('ontos.tenant_id', $1, true)`, [tenantId]), () => effect),
    );
  const asRuntime = (statement: string, params: readonly unknown[] = []) => runtime.unsafe(statement, params);
  const asTenantSql = (tenantId: string, statement: string, params: readonly unknown[] = []) =>
    asTenant(tenantId, runtime.unsafe(statement, params));
  const selectAsTenant = <Row extends Schema.Decoder<unknown>>(
    tenantId: string,
    schema: Row,
    statement: string,
    params: readonly unknown[] = [],
  ) => asTenantSql(tenantId, statement, params).pipe(decodeRows(schema));
  const selectAsRuntime = <Row extends Schema.Decoder<unknown>>(
    schema: Row,
    statement: string,
    params: readonly unknown[] = [],
  ) => runtime.unsafe(statement, params).pipe(decodeRows(schema));

  const claim = Effect.fnUntraced(function* claim(input: {
    readonly account?: string | undefined;
    readonly output: PublicationOutput;
    readonly source?: string;
    readonly targetId: string;
    readonly tenantId: string;
  }) {
    return yield* select(
      IdRow,
      `INSERT INTO ${S}.recipient_registration_claim (tenant_id, target_id, output, account_key, source_key, feed_label, target_country)
       VALUES ($1, $2, $3, $4, $5, $6, 'CZ') RETURNING id`,
      [
        input.tenantId,
        input.targetId,
        input.output,
        input.account ?? `account-${input.targetId}`,
        input.source ?? 'main',
        input.output === 'GOOGLE_MERCHANT' ? 'CZ' : null,
      ],
    );
  });

  const targetBasis = Effect.fnUntraced(function* targetBasis(target: SeededTarget) {
    const [row] = yield* select(
      TargetBasis,
      `SELECT generation_sequence::int, activation_epoch, current_configuration_version, invalidation_sequence::int FROM ${S}.publication_target WHERE tenant_id = $1 AND id = $2`,
      [target.tenantId, target.targetId],
    );
    return row;
  });

  const intentEvent = Effect.fnUntraced(function* intentEvent(
    target: SeededTarget,
    kind: 'ACTIVATED' | 'RECOVERED' | 'WITHDRAWN',
    epoch: number,
  ) {
    yield* run(
      `INSERT INTO ${S}.intent_event (tenant_id, target_id, kind, activation_epoch, business_intent_key) VALUES ($1, $2, $3, $4, $5)`,
      [target.tenantId, target.targetId, kind, epoch, `event-${yield* uuid}`],
    );
  });

  /** An activation as the lifecycle records it: the event of the new epoch first, then the target moves. */
  const activate = Effect.fnUntraced(function* activate(
    target: SeededTarget,
    kind: 'ACTIVATED' | 'RECOVERED' = 'ACTIVATED',
  ) {
    const epoch = ((yield* targetBasis(target))?.activation_epoch ?? 0) + 1;
    yield* intentEvent(target, kind, epoch);
    yield* run(
      `UPDATE ${S}.publication_target SET intent_state = 'ACTIVE', activation_epoch = $3 WHERE tenant_id = $1 AND id = $2`,
      [target.tenantId, target.targetId, epoch],
    );
    return epoch;
  });

  /** A withdrawal as the lifecycle records it: the event and the withdrawal of the current epoch, then the target moves. */
  const withdraw = Effect.fnUntraced(function* withdraw(target: SeededTarget) {
    const epoch = (yield* targetBasis(target))?.activation_epoch ?? 0;
    yield* admin.withTransaction(
      Effect.gen(function* recordWithdrawal() {
        yield* intentEvent(target, 'WITHDRAWN', epoch);
        yield* run(
          `INSERT INTO ${S}.withdrawal (tenant_id, target_id, activation_epoch, business_intent_key) VALUES ($1, $2, $3, $4)`,
          [target.tenantId, target.targetId, epoch, `withdrawal-${yield* uuid}`],
        );
        yield* run(`UPDATE ${S}.publication_target SET intent_state = 'WITHDRAWN' WHERE tenant_id = $1 AND id = $2`, [
          target.tenantId,
          target.targetId,
        ]);
      }),
    );
  });

  /**
   * A target as its lifecycle leaves it: a sitemap exists active; a feed holds its registration and then activates.
   * `registration: false` leaves a feed unregistered and therefore never activated, because the database refuses to
   * activate a feed that holds no registration.
   */
  const seedTarget = Effect.fnUntraced(function* seedTarget(
    output: PublicationOutput = 'SITEMAP',
    tenantId?: string,
    options: {
      readonly account?: string;
      readonly activate?: boolean;
      /** The Registry id of the application; every target otherwise gets one of its own. */
      readonly applicationId?: string;
      /** The Channel of a feed or sitemap target; B2C otherwise. */
      readonly channel?: 'B2B' | 'B2C';
      /** The company and Market of a feed target; every feed otherwise gets a company of its own. */
      readonly commercial?: { readonly marketId: string; readonly sellingLegalEntityId: string };
      /** The public key of the target, for a test whose deployment derives it; a random one otherwise. */
      readonly publicKey?: string;
      readonly registration?: boolean;
      /** The site host of a sitemap target; every sitemap otherwise gets a host of its own. */
      readonly siteHost?: string;
      /** The application's own name at the Registry; `shop-cz` otherwise. */
      readonly storefrontAppId?: string;
      readonly targetId?: string;
    } = {},
  ) {
    const tenant = tenantId ?? (yield* uuid);
    const targetId = options.targetId ?? (yield* uuid);
    const publicKey = options.publicKey ?? (yield* hexKey);
    const sitemap = output === 'SITEMAP';
    yield* admin.withTransaction(
      Effect.gen(function* insertTarget() {
        yield* run(
          `INSERT INTO ${S}.publication_target (tenant_id, id, output, storefront_app_id, storefront_application_id, channel, language, selling_legal_entity_id, market_id, currency, site_host, site_path_prefix, identity_key, public_key_digest, intent_state, activation_epoch, created_by_principal_id)
           VALUES ($1, $2, $3, $17, $4, $16, $5, $6, $7, $8, $9, $10, $11, sha256(convert_to($12, 'UTF8')), $13, $14, $15)`,
          [
            tenant,
            targetId,
            output,
            options.applicationId ?? (yield* uuid),
            sitemap ? null : 'cs',
            sitemap ? null : (options.commercial?.sellingLegalEntityId ?? (yield* uuid)),
            sitemap ? null : (options.commercial?.marketId ?? 'cz-market'),
            sitemap ? null : 'CZK',
            sitemap ? (options.siteHost ?? `${targetId}.obchod.cz`) : null,
            sitemap ? '/' : null,
            `target-${targetId}`,
            publicKey,
            sitemap ? 'ACTIVE' : 'NEVER_ACTIVATED',
            sitemap ? 1 : 0,
            yield* uuid,
            options.channel ?? 'B2C',
            options.storefrontAppId ?? 'shop-cz',
          ],
        );
        yield* run(
          `INSERT INTO ${S}.configuration_version (tenant_id, target_id, version, created_by_principal_id) VALUES ($1, $2, 1, $3)`,
          [tenant, targetId, yield* uuid],
        );
      }),
    );
    const seeded = { output, publicKey, targetId, tenantId: tenant } satisfies SeededTarget;
    if (!sitemap && options.registration !== false) {
      yield* claim({ account: options.account, output, targetId, tenantId: tenant });
      if (options.activate !== false) {
        yield* activate(seeded);
      }
    }
    return seeded;
  });

  interface Basis {
    readonly activationEpoch: number;
    readonly attemptId: string;
    readonly configurationVersion: number;
    readonly generationSequence: number;
    readonly invalidationSequence: number;
  }

  const startAttempt = Effect.fnUntraced(function* startAttempt(target: SeededTarget) {
    const row = yield* targetBasis(target);
    const attemptId = yield* uuid;
    const generationSequence = (row?.generation_sequence ?? 0) + 1;
    yield* run(
      `INSERT INTO ${S}.generation_attempt (tenant_id, id, target_id, generation_sequence, activation_epoch, configuration_version, invalidation_sequence_seen, lease_expires_at, lease_holder)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '5 minutes', 'test-worker')`,
      [
        target.tenantId,
        attemptId,
        target.targetId,
        generationSequence,
        row?.activation_epoch,
        row?.current_configuration_version,
        row?.invalidation_sequence,
      ],
    );
    return {
      activationEpoch: row?.activation_epoch ?? 0,
      attemptId,
      configurationVersion: row?.current_configuration_version ?? 0,
      generationSequence,
      invalidationSequence: row?.invalidation_sequence ?? 0,
    } satisfies Basis;
  });

  const completeAttempt = (target: SeededTarget, attemptId: string) =>
    run(
      `UPDATE ${S}.generation_attempt SET state = 'COMPLETED', finished_at = now() WHERE tenant_id = $1 AND id = $2`,
      [target.tenantId, attemptId],
    );

  const evidence = Effect.fnUntraced(function* evidence(
    target: SeededTarget,
    attemptId: string,
    completeness: 'COMPLETE' | 'NOT_ESTABLISHED',
  ) {
    const id = yield* uuid;
    yield* run(
      `INSERT INTO ${S}.source_evidence (tenant_id, id, attempt_id, owner, contract_version, reference, observed_at, role, completeness)
       VALUES ($1, $2, $3, 'CATALOG', 'test-v1', 'test-evidence', now(), 'COMPLETENESS', $4)`,
      [target.tenantId, id, attemptId, completeness],
    );
    return id;
  });

  /** A complete revision with one primary artifact of two chunks, as a finished generation attempt leaves it. */
  const addChunks = (target: SeededTarget, revisionId: string, artifactId: string) =>
    Effect.forEach(
      ['abc', 'def'],
      (text, chunkNumber) =>
        run(
          `INSERT INTO ${S}.artifact_chunk (tenant_id, artifact_id, chunk_number, revision_id, target_id, bytes) VALUES ($1, $2, $3, $4, $5, convert_to($6, 'UTF8'))`,
          [target.tenantId, artifactId, chunkNumber, revisionId, target.targetId, text],
        ),
      { concurrency: 1, discard: true },
    );

  const buildRevision = Effect.fnUntraced(function* buildRevision(
    target: SeededTarget,
    options: {
      /** `false` builds a revision with no artifact at all. */
      readonly artifact?: boolean;
      /** Store the two chunks `abc` and `def`; `false` leaves the artifact without its bytes. */
      readonly chunks?: boolean;
      /** The chunk count and byte length the artifact declares; the stored bytes are always `abcdef` in two chunks. */
      readonly declared?: { readonly byteLength: number; readonly chunkCount: number };
      readonly validForSeconds?: number;
    } = {},
  ) {
    const basis = yield* startAttempt(target);
    const evidenceId = yield* evidence(target, basis.attemptId, 'COMPLETE');
    yield* completeAttempt(target, basis.attemptId);
    const revisionId = yield* uuid;
    yield* run(
      `INSERT INTO ${S}.publication_revision (tenant_id, id, target_id, attempt_id, generation_sequence, activation_epoch, configuration_version, invalidation_sequence_seen, completeness_evidence_id, item_count, valid_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, CASE WHEN $10::int IS NULL THEN NULL ELSE now() + make_interval(secs => $10::int) END)`,
      [
        target.tenantId,
        revisionId,
        target.targetId,
        basis.attemptId,
        basis.generationSequence,
        basis.activationEpoch,
        basis.configurationVersion,
        basis.invalidationSequence,
        evidenceId,
        options.validForSeconds ?? null,
      ],
    );
    const artifactId = yield* uuid;
    if (options.artifact !== false) {
      yield* run(
        `INSERT INTO ${S}.revision_artifact (tenant_id, id, target_id, revision_id, name, kind, content_type, byte_length, chunk_count, sha256, is_primary)
         VALUES ($1, $2, $3, $4, 'document.xml', $5, 'application/xml; charset=utf-8', $6, $7, sha256(convert_to('abcdef', 'UTF8')), true)`,
        [
          target.tenantId,
          artifactId,
          target.targetId,
          revisionId,
          target.output === 'SITEMAP' ? 'SITEMAP_INDEX' : 'FEED',
          options.declared?.byteLength ?? 6,
          options.declared?.chunkCount ?? 2,
        ],
      );
    }
    if (options.chunks !== false && options.artifact !== false) {
      yield* addChunks(target, revisionId, artifactId);
    }
    return { artifactId, basis, revisionId };
  });

  /**
   * Makes a revision the published one as the runtime role does, with the Tenant scope installed: the issuance row, then
   * the pointer, in one transaction. The admin client is not used, so a privilege the runtime role lacks fails here.
   */
  const publish = (target: SeededTarget, revisionId: string, previousRevisionId?: string, epoch = 1) =>
    asTenant(
      target.tenantId,
      Effect.gen(function* publishInTransaction() {
        const id = yield* uuid;
        yield* runtime.unsafe(
          `INSERT INTO ${S}.issuance (tenant_id, id, target_id, revision_id, previous_revision_id, activation_epoch, business_intent_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [target.tenantId, id, target.targetId, revisionId, previousRevisionId ?? null, epoch, `issue-${id}`],
        );
        return previousRevisionId === undefined
          ? yield* runtime.unsafe(
              `INSERT INTO ${S}.published_revision (tenant_id, target_id, revision_id, issuance_id, previous_revision_id, activation_epoch) VALUES ($1, $2, $3, $4, NULL, $5)`,
              [target.tenantId, target.targetId, revisionId, id, epoch],
            )
          : yield* runtime.unsafe(
              `UPDATE ${S}.published_revision SET revision_id = $3, issuance_id = $4, previous_revision_id = $5, activation_epoch = $6 WHERE tenant_id = $1 AND target_id = $2`,
              [target.tenantId, target.targetId, revisionId, id, previousRevisionId, epoch],
            );
      }),
    );

  return {
    activate,
    addChunks,
    admin,
    asRuntime,
    asTenant,
    asTenantSql,
    buildRevision,
    claim,
    completeAttempt,
    evidence,
    intentEvent,
    publish,
    run,
    runtime,
    seedTarget,
    select,
    selectAsRuntime,
    selectAsTenant,
    startAttempt,
    withdraw,
  };
};

export const schemaWorld = scratchDatabase.pipe(Effect.map(schemaWorldOver));
