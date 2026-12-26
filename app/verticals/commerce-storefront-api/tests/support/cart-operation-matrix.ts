import { storefrontProblemCatalogue } from '@app/commerce-storefront-api-contracts/error-catalogue';
import { Schema } from 'effect';

/*
 * The operation and contract matrix of the Cart (E29 #1906, #2004 B2): every public Cart operation of the Storefront API,
 * with its route, the owner operations one request may call and their budget, the audiences and the error classes, read
 * from the published OpenAPI document and checked against the owners' own manifests (the generated authorization
 * catalogue lists every Read and Action each manifest publishes). Nothing here is typed by hand: a route, an owner
 * operation or an error code that changes moves the matrix, and a test compares it to the sources it was read from.
 */

const OperationSchema = Schema.Struct({
  operationId: Schema.String.pipe(Schema.brand('CartOperationId')),
  responses: Schema.Record(Schema.String, Schema.Json),
  'x-ontos-audience': Schema.Struct({
    actors: Schema.Array(Schema.String),
    channels: Schema.Array(Schema.String),
  }),
  'x-ontos-error-codes': Schema.Array(Schema.String),
  'x-ontos-owner-attempt-budget': Schema.Number,
  'x-ontos-owner-operations': Schema.Array(Schema.String),
});

const DocumentSchema = Schema.Struct({
  info: Schema.Struct({ version: Schema.String }),
  paths: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json)),
});

const CatalogueSchema = Schema.Struct({
  modules: Schema.Array(
    Schema.Struct({
      descriptors: Schema.Array(
        Schema.Struct({
          entrypoint: Schema.optionalKey(
            Schema.Struct({
              access: Schema.String,
              entrypointKey: Schema.String.pipe(Schema.brand('OwnerEntrypointKey')),
              role: Schema.String,
            }),
          ),
        }),
      ),
    }),
  ),
});

const METHODS = ['delete', 'get', 'patch', 'post', 'put'] as const;

/** One owner operation a route may call, with what the owner's manifest says of it (absent when no manifest publishes it). */
export interface OwnerOperationFact {
  readonly access: string | undefined;
  readonly key: string;
  readonly owner: string;
  readonly role: string | undefined;
}

export interface ErrorClass {
  readonly code: string;
  readonly recovery: string;
  readonly retry: string;
  readonly statuses: readonly number[];
}

export interface CartOperationRow {
  readonly actors: readonly string[];
  readonly attemptBudget: number;
  readonly channels: readonly string[];
  readonly errorClasses: readonly ErrorClass[];
  readonly method: string;
  readonly operationId: string;
  readonly ownerCalls: number;
  readonly ownerOperations: readonly OwnerOperationFact[];
  readonly path: string;
  /** The status codes the document lists for the route. */
  readonly statuses: readonly string[];
}

export interface CartOperationMatrix {
  /** The version of the published document the rows were read from. */
  readonly contractVersion: string;
  readonly rows: readonly CartOperationRow[];
}

const decodeOperation = Schema.decodeUnknownSync(OperationSchema);

/** The OpenAPI document the Storefront API publishes, read where it enters the matrix. */
export const readPublishedDocument = Schema.decodeUnknownSync(DocumentSchema);
export type PublishedDocument = typeof DocumentSchema.Type;

/** The authorization catalogue generated from the owners' manifests, read where it enters the matrix. */
export const readAuthorizationCatalogue = Schema.decodeUnknownSync(CatalogueSchema);
export type AuthorizationCatalogue = typeof CatalogueSchema.Type;

const problemOf = (code: string) => Object.entries(storefrontProblemCatalogue).find(([known]) => known === code)?.[1];

/** The owner of `commerce.<module>.…`: the module part of an owner operation key. */
const ownerOf = (key: string): string => key.split('.').slice(0, 2).join('.');

/**
 * The matrix of the Cart operations of a published OpenAPI document, against the owner operations the generated
 * authorization catalogue (read from the owners' manifests) publishes. A route is a Cart operation when its path sits under
 * `/carts/`.
 */
export const cartOperationMatrix = (
  published: PublishedDocument,
  catalogue: AuthorizationCatalogue,
): CartOperationMatrix => {
  const entrypoints = new Map(
    catalogue.modules.flatMap(({ descriptors }) =>
      descriptors.flatMap(({ entrypoint }) =>
        entrypoint === undefined ? [] : [[String(entrypoint.entrypointKey), entrypoint]],
      ),
    ),
  );
  const rows = Object.entries(published.paths)
    .filter(([path]) => path.includes('/carts/'))
    .flatMap(([path, methods]) =>
      METHODS.flatMap((method) => {
        const raw = methods[method];
        if (raw === undefined) {
          return [];
        }
        const operation = decodeOperation(raw);
        return [
          {
            actors: operation['x-ontos-audience'].actors,
            attemptBudget: operation['x-ontos-owner-attempt-budget'],
            channels: operation['x-ontos-audience'].channels,
            errorClasses: operation['x-ontos-error-codes'].map((code): ErrorClass => {
              const entry = problemOf(code);
              return {
                code,
                recovery: entry?.recovery ?? 'UNCATALOGUED',
                retry: entry?.retry ?? 'UNCATALOGUED',
                statuses: entry?.statuses ?? [],
              };
            }),
            method: method.toUpperCase(),
            operationId: operation.operationId,
            ownerCalls: operation['x-ontos-owner-operations'].length,
            ownerOperations: operation['x-ontos-owner-operations'].map((key): OwnerOperationFact => ({
              access: entrypoints.get(key)?.access,
              key,
              owner: ownerOf(key),
              role: entrypoints.get(key)?.role,
            })),
            path,
            statuses: Object.keys(operation.responses),
          } satisfies CartOperationRow,
        ];
      }),
    );
  return { contractVersion: published.info.version, rows };
};

/** The matrix as a Markdown table, for the evidence folder. */
export const renderCartOperationMatrix = ({ contractVersion, rows }: CartOperationMatrix): string =>
  [
    `Storefront API document version ${contractVersion}; generated from the published OpenAPI document and the owners' manifests (authorization catalogue).`,
    '',
    '| Operation | Route | Actors | Owner calls | Budget | Owners | Retry classes |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => {
      const owners = [...new Set(row.ownerOperations.map(({ owner }) => owner))].join(', ');
      const retry = Object.entries(Object.groupBy(row.errorClasses, ({ retry: kind }) => kind))
        .map(([kind, codes]) => `${kind}: ${String(codes?.length ?? 0)}`)
        .join(', ');
      return `| ${row.operationId} | ${row.method} ${row.path} | ${row.actors.join(', ')} | ${String(row.ownerCalls)} | ${String(row.attemptBudget)} | ${owners} | ${retry} |`;
    }),
    '',
  ].join('\n');
