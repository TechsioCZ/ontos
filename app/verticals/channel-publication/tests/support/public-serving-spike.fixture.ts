import { PublicDocumentKeySchema } from '@app/channel-publication-contracts/public-document';
import type { PublicDocumentKey } from '@app/channel-publication-contracts/public-document';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import type { PgClient } from '@effect/sql-pg';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Array as EffectArray, Effect, Option, Schema, Stream } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from 'effect/http-api';

/*
 * Test-owned proof of the public serving seam recorded in docs/architecture/CHANNEL_PUBLICATION.md: its HttpApi
 * contract, handler and database routines. Its tables live in a scratch schema the test creates and drops, so no
 * migration of this owner carries them.
 */

const XML_CONTENT_TYPE = 'application/xml; charset=utf-8';
/** A client may keep the document but must revalidate it, and revalidation runs after admissibility. */
const validators = { 'cache-control': Schema.Literal('no-cache'), etag: Schema.String };
const refused = { 'cache-control': Schema.Literal('no-store') };

const NotFoundProblem = makeProblemDetailsSchema('PublicDocumentNotFoundProblem', 404);
const UnavailableProblem = makeRetryableProblemDetailsSchema('PublicDocumentUnavailableProblem', 503);

export const publicDocumentSpikeApi = HttpApi.make('PublicDocumentSpikeApi').add(
  HttpApiGroup.make('publicDocument')
    .add(
      HttpApiEndpoint.get('document', '/channel-publication/public/:publicKey', {
        error: [
          HttpApiSchema.WithHeaders(NotFoundProblem, refused),
          HttpApiSchema.WithHeaders(UnavailableProblem, refused),
        ],
        headers: { 'if-none-match': Schema.optionalKey(Schema.String) },
        params: { publicKey: Schema.String },
        success: [
          HttpApiSchema.WithHeaders(HttpApiSchema.StreamUint8Array({ contentType: XML_CONTENT_TYPE }), validators),
          HttpApiSchema.WithHeaders(HttpApiSchema.Empty(304), validators),
        ],
      }),
    )
    // An anonymous fetcher sends whatever headers it likes; the closed parse rule of the module APIs must not apply.
    .annotate(HttpApi.HeadersParseOptions, { onExcessProperty: 'ignore' }),
);

const notFound = Effect.fail(
  HttpApiSchema.withHeaders({
    body: {
      _tag: 'PublicDocumentNotFoundProblem' as const,
      detail: 'No document is published at this address.',
      status: 404 as const,
      title: 'Document not found',
      type: 'about:blank',
    },
    headers: { 'cache-control': 'no-store' as const },
  }),
);
const unavailable = Effect.fail(
  HttpApiSchema.withHeaders({
    body: {
      _tag: 'PublicDocumentUnavailableProblem' as const,
      detail: 'The document cannot be issued right now.',
      retryable: true as const,
      status: 503 as const,
      title: 'Document temporarily not issued',
      type: 'about:blank',
    },
    headers: { 'cache-control': 'no-store' as const },
  }),
);

/** If-None-Match compares weakly and may list several tags or `*` (RFC 9110 section 13.1.2). */
const matchesEntityTag = (header: string, entityTag: string): boolean =>
  header
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//u, ''))
    .some((candidate) => candidate === '*' || candidate === entityTag);

const DocumentRow = Schema.Struct({
  chunk_count: Schema.Int,
  issued: Schema.Boolean,
  revision: Schema.String,
  tenant_id: Schema.String,
});
const ChunkRow = Schema.Struct({ bytes: Schema.Uint8Array });

class SpikeChunkGone extends Schema.TaggedError<SpikeChunkGone>()('SpikeChunkGone', {
  chunkNumber: Schema.Int,
}) {}

/** The two routines an anonymous request may call, as the runtime role. */
export const makeSpikeStore = (runtime: PgClient.PgClient, schema: string) => ({
  findDocument: (publicKey: PublicDocumentKey) =>
    runtime
      .unsafe(`SELECT * FROM "${schema}".find_public_document($1)`, [publicKey])
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(DocumentRow))),
        Effect.map(EffectArray.head),
        Effect.orDie,
      ),
  readChunk: (publicKey: PublicDocumentKey, revision: string, chunkNumber: number) =>
    runtime
      .unsafe(`SELECT * FROM "${schema}".read_public_document_chunk($1, $2, $3)`, [publicKey, revision, chunkNumber])
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ChunkRow))),
        Effect.orDie,
        Effect.flatMap((rows) =>
          Option.match(EffectArray.head(rows), {
            onNone: () => Effect.fail(new SpikeChunkGone({ chunkNumber })),
            onSome: (row) => Effect.succeed(row.bytes),
          }),
        ),
      ),
});

export type SpikeStore = ReturnType<typeof makeSpikeStore>;

const isPublicDocumentKey = Schema.is(PublicDocumentKeySchema);

/** The bytes of exactly the announced revision, one stored chunk at a time. */
const documentBytes = (store: SpikeStore, publicKey: PublicDocumentKey, document: typeof DocumentRow.Type) =>
  Stream.range(0, document.chunk_count - 1).pipe(
    Stream.mapEffect((chunkNumber) => store.readChunk(publicKey, document.revision, chunkNumber)),
  );

/** A `304` repeats the validators of the answer it stands for and carries no body. */
const notModified = (headers: { readonly 'cache-control': 'no-cache'; readonly etag: string }) =>
  Effect.void.pipe(Effect.map((body) => HttpApiSchema.withHeaders({ body, headers })));

const publicDocumentSpikeLive = (store: SpikeStore) =>
  HttpApiBuilder.group(publicDocumentSpikeApi, 'publicDocument', (handlers) =>
    handlers.handle('document', ({ headers, params }) =>
      Effect.gen(function* servePublicDocument() {
        const { publicKey } = params;
        if (!isPublicDocumentKey(publicKey)) {
          return yield* notFound;
        }
        const found = yield* store.findDocument(publicKey);
        if (Option.isNone(found)) {
          return yield* notFound;
        }
        const document = found.value;
        if (!document.issued) {
          return yield* unavailable;
        }
        const etag = `"${document.revision}"`;
        const answerHeaders = { 'cache-control': 'no-cache' as const, etag };
        const condition = headers['if-none-match'];
        if (condition !== undefined && matchesEntityTag(condition, etag)) {
          return yield* notModified(answerHeaders);
        }
        return HttpApiSchema.withHeaders({
          body: documentBytes(store, publicKey, document),
          headers: answerHeaders,
        });
      }),
    ),
  );

export const makePublicServingSpikeRuntime = (store: SpikeStore) =>
  assembleEffectBffRuntime({ api: publicDocumentSpikeApi, handlers: publicDocumentSpikeLive(store) });

/**
 * The persistence shape the domain schema has to keep: forced Tenant row-level security, no table privilege for the
 * runtime role, and SECURITY DEFINER routines that derive the Tenant from the opaque key and refuse inside a scope.
 */
export const spikeSchemaStatements = (schema: string): readonly string[] => {
  const tenantScope = `tenant_id = nullif(current_setting('ontos.tenant_id', true), '')::uuid`;
  return [
    `CREATE SCHEMA "${schema}"`,
    `CREATE TABLE "${schema}".document (
       tenant_id uuid NOT NULL, public_key text NOT NULL UNIQUE, revision text NOT NULL,
       issued boolean NOT NULL, chunk_count integer NOT NULL, PRIMARY KEY (tenant_id, public_key))`,
    `CREATE TABLE "${schema}".chunk (
       tenant_id uuid NOT NULL, public_key text NOT NULL, chunk_number integer NOT NULL, bytes bytea NOT NULL,
       PRIMARY KEY (tenant_id, public_key, chunk_number),
       FOREIGN KEY (tenant_id, public_key) REFERENCES "${schema}".document (tenant_id, public_key))`,
    ...['document', 'chunk'].flatMap((table) => [
      `ALTER TABLE "${schema}".${table} ENABLE ROW LEVEL SECURITY`,
      `ALTER TABLE "${schema}".${table} FORCE ROW LEVEL SECURITY`,
      `CREATE POLICY ${table}_tenant ON "${schema}".${table} TO ontos_runtime USING (${tenantScope}) WITH CHECK (${tenantScope})`,
    ]),
    `CREATE FUNCTION "${schema}".assert_no_operational_scope() RETURNS void
     LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
     BEGIN
       IF coalesce(current_setting('ontos.tenant_id', true), '') <> ''
         OR coalesce(current_setting('ontos.legal_entity_id', true), '') <> '' THEN
         RAISE EXCEPTION 'public document routines run without an operational scope' USING ERRCODE = '42501';
       END IF;
     END;
     $$`,
    `CREATE FUNCTION "${schema}".find_public_document(p_public_key text)
     RETURNS TABLE(tenant_id uuid, revision text, issued boolean, chunk_count integer)
     LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
     BEGIN
       PERFORM "${schema}".assert_no_operational_scope();
       RETURN QUERY SELECT d.tenant_id, d.revision, d.issued, d.chunk_count
       FROM "${schema}".document AS d WHERE d.public_key = p_public_key;
     END;
     $$`,
    // A chunk is answered only for the revision the response announced, never for its replacement.
    `CREATE FUNCTION "${schema}".read_public_document_chunk(p_public_key text, p_revision text, p_chunk_number integer)
     RETURNS TABLE(bytes bytea)
     LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
     BEGIN
       PERFORM "${schema}".assert_no_operational_scope();
       RETURN QUERY SELECT c.bytes FROM "${schema}".document AS d
       INNER JOIN "${schema}".chunk AS c ON c.tenant_id = d.tenant_id AND c.public_key = d.public_key
       WHERE d.public_key = p_public_key AND d.revision = p_revision AND c.chunk_number = p_chunk_number;
     END;
     $$`,
    `REVOKE ALL ON ALL FUNCTIONS IN SCHEMA "${schema}" FROM PUBLIC`,
    `GRANT USAGE ON SCHEMA "${schema}" TO ontos_runtime`,
    `GRANT EXECUTE ON FUNCTION "${schema}".find_public_document(text),
       "${schema}".read_public_document_chunk(text, text, integer) TO ontos_runtime`,
  ];
};
