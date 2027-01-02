import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { executeImportSourceCatalogWithAuthorization } from '@app/merchandise/apis/import-source-catalog-action/client';
import { importSourceCatalogActionErrors } from '@app/merchandise/apis/import-source-catalog-action';
import {
  ImportNativeRowSchema,
  ImportSourceCatalogPayloadSchema,
  MediaImageReferenceSchema,
} from '@app/merchandise/contracts/import-source-catalog';
import type { ImportNativeRow, ImportedNativeRow } from '@app/merchandise/contracts/import-source-catalog';
import { GatewayForbiddenProblemSchema } from '@app/shared-contracts';
import { Effect, Match, Predicate, Redacted, Schema } from 'effect';
import { symmyInvalidProblem, symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import { SymmyDemoCatalogBatchResponseSchema } from './demo-catalog-contract.ts';
import type {
  SymmyDemoCategoriesBatchRequest,
  SymmyDemoMediaUploadRequest,
  SymmyDemoProductsBatchRequest,
  SymmyDemoProductUpdates,
} from './demo-catalog-contract.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';
import { resolveSymmyOwnerReleaseBase } from './owner-release-transport.ts';
import {
  symmyDemoCatalogDigest as digest,
  symmyDemoCatalogScopeIdentity as scopeIdentity,
  symmyDemoCategoryId,
  symmyDemoCategoryPrefix,
} from './demo-catalog-identity.ts';
import { withoutSeo } from './ignored-seo.ts';

export { symmyDemoCategoryId } from './demo-catalog-identity.ts';
export { importSourceCatalogActionErrors } from '@app/merchandise/apis/import-source-catalog-action';

const ownerProblemSchema = Schema.Union(importSourceCatalogActionErrors);
const isOwnerProblem = Schema.is(ownerProblemSchema);
const isMediaImageReference = Schema.is(MediaImageReferenceSchema);

export const symmyDemoCatalogOwnerOperation = {
  entrypointKey: 'demo.merchandise.import-source-catalog',
  moduleId: 'demo.merchandise',
  schemaVersion: '1',
} as const;

const forbidden = GatewayForbiddenProblemSchema.make({
  detail: 'The current integration route cannot import this company catalog.',
  status: GatewayForbiddenProblemSchema.fields.status.literal,
  title: 'Catalog import forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});

export interface SymmyDemoCatalogContext {
  readonly admission: SymmyIngressAdmission;
  readonly idempotencyKey: string;
  /** Server-owned list matching STOREFRONT_IMAGE_HOSTS. CoreMedia uploads do not depend on an external host. */
  readonly imageHosts?: readonly string[];
  readonly newRequestIdentifier: Effect.Effect<string, typeof symmyUnavailableProblem>;
  readonly scope: SymmySourceReadScope;
}

const requireScope = (context: SymmyDemoCatalogContext) =>
  context.scope.legalEntityId !== undefined &&
  context.idempotencyKey.length > 0 &&
  context.idempotencyKey.length <= 200 &&
  context.scope.allowedOwnerOperations.some(
    ({ entrypointKey, moduleId, schemaVersion }) =>
      entrypointKey === symmyDemoCatalogOwnerOperation.entrypointKey &&
      moduleId === symmyDemoCatalogOwnerOperation.moduleId &&
      schemaVersion === '1',
  )
    ? Effect.succeed(context.scope.legalEntityId)
    : Effect.fail(forbidden);

/** Every attempt acquires a fresh audience/company assertion and retains the owner's typed recovery failures. */
const write = Effect.fn('SymmyDemoCatalog.write')(function* write(
  context: SymmyDemoCatalogContext,
  payload: typeof ImportSourceCatalogPayloadSchema.Type,
  itemKey: string,
) {
  const company = yield* requireScope(context);
  if (context.admission.acquireOwnerAssertion === undefined) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const assertion = yield* context.admission.acquireOwnerAssertion({ audience: 'merchandise', legalEntityId: company });
  if (assertion.compositionRevision !== context.admission.compositionRevision) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(assertion.apiBaseUrl, 'merchandise');
  const idempotencyKey = yield* Schema.encodeEffect(Schema.String.pipe(Schema.Array, Schema.fromJsonString))([
    yield* scopeIdentity(context.scope),
    context.idempotencyKey,
    itemKey,
  ]).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
    Effect.flatMap(digest),
  );
  const result = yield* executeImportSourceCatalogWithAuthorization(
    payload,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* context.newRequestIdentifier,
    { baseUrl, compositionRevision: assertion.compositionRevision, idempotencyKey },
  ).pipe(Effect.mapError((error) => (isOwnerProblem(error) ? error : symmyUnavailableProblem)));
  if (!('entityIds' in result)) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  return result;
});

const decodeCommand = (
  command: typeof ImportSourceCatalogPayloadSchema.Encoded.command,
  expectedRevision: number,
  sourceRequestDigest: string,
) =>
  Schema.decodeUnknownEffect(ImportSourceCatalogPayloadSchema)({ command, expectedRevision, sourceRequestDigest }).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)),
  );

type Applied = (typeof SymmyDemoCatalogBatchResponseSchema.Type)['items'][number];

const decodeNativeRows = Schema.decodeUnknownEffect(Schema.NonEmptyArray(ImportNativeRowSchema));
/** Every row is checked before the first one is written. */
const nativeRows = (rows: readonly (typeof ImportNativeRowSchema.Encoded)[]) =>
  decodeNativeRows(rows).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));

/**
 * How much one owner call carries: each row counts itself and the variants it names. A tuning value inside OntOS, never
 * a limit a caller can meet: a request of any size becomes as many calls as it needs, and a row heavier than this goes
 * alone. A request interrupted across a release that changes it is refused as changed, never applied twice.
 */
const OWNER_CALL_WEIGHT = 200;
const weightOf = (row: ImportNativeRow) =>
  Match.value(row).pipe(
    Match.tagsExhaustive({
      CreateCategory: () => 1,
      CreateProduct: ({ variants }) => 1 + (variants?.length ?? 0),
      UpdateNativeProduct: ({ patch }) => 1 + (patch.variants?.length ?? 0) + (patch.addVariants?.length ?? 0),
    }),
  );

/** The rows after `first` that go to the owner with it. */
const rowsWith = (first: ImportNativeRow, following: readonly ImportNativeRow[]) => {
  let weight = weightOf(first);
  const end = following.findIndex((row) => {
    weight += weightOf(row);
    return weight > OWNER_CALL_WEIGHT;
  });
  return end === -1 ? following : following.slice(0, end);
};

/** The owner names the record a row edits or creates under a known id, and an edited product's new version. */
const answersRow = (row: ImportNativeRow | undefined, answer: ImportedNativeRow) =>
  row !== undefined &&
  (Predicate.isTagged(row, 'CreateProduct') || String(answer.entityId) === String(row.id)) &&
  (!Predicate.isTagged(row, 'UpdateNativeProduct') || answer.updatedAt !== undefined);

interface NativeRowsRequest {
  readonly kind: 'category' | 'product' | 'update-product';
  readonly rows: readonly ImportNativeRow[];
  readonly sourceRequestDigest: string;
}
/** The saved rows of one request, appended in place: a request holds any number of rows. */
interface SavedRows {
  readonly items: Applied[];
  readonly revision: number;
}

/** One owner call: it carries `next` and the rows after it that fit. */
const writeCall = Effect.fn('SymmyDemoCatalog.writeCall')(function* writeCall(
  context: SymmyDemoCatalogContext,
  { kind, rows, sourceRequestDigest }: NativeRowsRequest,
  { items, revision }: SavedRows,
  next: ImportNativeRow,
) {
  const start = items.length;
  const sent = [next, ...rowsWith(next, rows.slice(start + 1))] as const;
  const result = yield* write(
    context,
    { command: { _tag: 'ImportNativeRows', rows: sent }, expectedRevision: revision, sourceRequestDigest },
    `${kind}:${start}`,
  );
  const answers = result.rows ?? [];
  if (
    answers.length === 0 ||
    answers.at(-1)?.revision !== result.revision ||
    !answers.every((answer, index) => answersRow(sent[index], answer))
  ) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  for (const answer of answers) {
    items.push({ ...answer, index: items.length, outcome: 'APPLIED' });
  }
  return { items, revision: result.revision } satisfies SavedRows;
});

/**
 * Writes the rows in request order, one owner call after another because they share the company's catalog revision. The
 * owner saves the leading rows of a call up to the first one it cannot apply and answers how many; the next call then
 * starts with that row, and its refusal ends the request with every earlier row saved. A call is keyed by its first
 * row, so a retry replays the receipts of finished calls and continues with the first unfinished one.
 */
const writeRows = (
  context: SymmyDemoCatalogContext,
  request: NativeRowsRequest,
  saved: SavedRows,
): ReturnType<typeof writeCall> => {
  const next = request.rows[saved.items.length];
  return next === undefined
    ? Effect.succeed(saved)
    : writeCall(context, request, saved, next).pipe(Effect.flatMap((after) => writeRows(context, request, after)));
};

const decodeResponse = Schema.decodeUnknownEffect(Schema.toType(SymmyDemoCatalogBatchResponseSchema));
const response = (context: SymmyDemoCatalogContext, company: string, items: readonly Applied[], revision: number) =>
  decodeResponse({
    items,
    legalEntityId: company,
    ownerModuleId: 'demo.merchandise',
    revision,
    tenantId: context.scope.tenantId,
  }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));

export const executeSymmyDemoCategoriesBatch = Effect.fn('SymmyDemoCatalog.categories')(function* categories(
  context: SymmyDemoCatalogContext,
  request: SymmyDemoCategoriesBatchRequest,
) {
  const company = yield* requireScope(context);
  if (new Set(request.categories.map(({ code }) => code)).size !== request.categories.length) {
    return yield* Effect.fail(symmyInvalidProblem);
  }
  // Parents in this batch must precede their children. Refuse before the first write, never after a partial import.
  const positions = new Map(request.categories.map(({ code }, index) => [code, index]));
  if (
    request.categories.some(({ parentCode }, index) =>
      parentCode === undefined ? false : (positions.get(parentCode) ?? -1) >= index,
    )
  ) {
    return yield* Effect.fail(symmyInvalidProblem);
  }
  const categoryRow = Effect.fn('SymmyDemoCatalog.categoryRow')(function* categoryRow(
    category: SymmyDemoCategoriesBatchRequest['categories'][number],
  ) {
    const { code, parentCode, ...fields } = withoutSeo(category);
    // Symmy sends an existing category again only with SEO texts; that stays accepted and changes nothing.
    const keepExisting = category.seoTitle !== undefined || category.seoDescription !== undefined;
    return {
      ...fields,
      _tag: 'CreateCategory' as const,
      id: yield* symmyDemoCategoryId(context.scope, code),
      keepExisting,
      parentId: parentCode === undefined ? null : yield* symmyDemoCategoryId(context.scope, parentCode),
      // Imported siblings share one position and so list in the order they arrived, in whichever call each one came.
      position: 0,
    };
  });
  const rows = yield* nativeRows(yield* Effect.forEach(request.categories, categoryRow, { concurrency: 1 }));
  const { items, revision } = yield* writeRows(
    context,
    { kind: 'category', rows, sourceRequestDigest: computeCanonicalValueHash(request) },
    { items: [], revision: request.expectedRevision },
  );
  return yield* response(context, company, items, revision);
});

const validateCatalogFields = Effect.fn('SymmyDemoCatalog.validateFields')(function* validateFields(
  context: SymmyDemoCatalogContext,
  products: readonly { readonly categoryId?: string; readonly images?: readonly string[] }[],
) {
  const categoryPrefix = yield* symmyDemoCategoryPrefix(context.scope);
  if (products.some(({ categoryId }) => categoryId !== undefined && !categoryId.startsWith(categoryPrefix))) {
    return yield* Effect.fail(forbidden);
  }
  const imageHosts = new Set(['www.akros.cz', ...(context.imageHosts ?? [])]);
  if (
    products.some(({ images }) =>
      (images ?? []).some((image) => {
        const url = URL.parse(image);
        return (
          url === null ||
          !imageHosts.has(url.hostname) ||
          (url.hostname === 'www.akros.cz' && !url.pathname.startsWith('/data/'))
        );
      }),
    )
  ) {
    return yield* Effect.fail(symmyInvalidProblem);
  }
  return yield* Effect.void;
});

export const executeSymmyDemoProductUpdates = Effect.fn('SymmyDemoCatalog.updateProducts')(function* updateProducts(
  context: SymmyDemoCatalogContext,
  request: SymmyDemoProductUpdates,
) {
  const company = yield* requireScope(context);
  yield* validateCatalogFields(
    context,
    request.products.map(({ patch }) => patch),
  );
  const rows = request.products.map(({ expectedUpdatedAt, patch, productId }) => ({
    _tag: 'UpdateNativeProduct' as const,
    expectedUpdatedAt,
    id: productId,
    patch: withoutSeo(patch),
  }));
  const { items, revision } = yield* writeRows(
    context,
    { kind: 'update-product', rows, sourceRequestDigest: computeCanonicalValueHash(request) },
    { items: [], revision: request.expectedRevision },
  );
  return yield* response(context, company, items, revision);
});

export const executeSymmyDemoProductsBatch = Effect.fn('SymmyDemoCatalog.products')(function* products(
  context: SymmyDemoCatalogContext,
  request: SymmyDemoProductsBatchRequest,
) {
  const company = yield* requireScope(context);
  yield* validateCatalogFields(context, request.products);
  const productRow = Effect.fn('SymmyDemoCatalog.productRow')(function* productRow({
    categoryCode,
    ...fields
  }: SymmyDemoProductsBatchRequest['products'][number]) {
    const row = { ...withoutSeo(fields), _tag: 'CreateProduct' as const };
    return categoryCode === undefined
      ? row
      : { ...row, categoryId: yield* symmyDemoCategoryId(context.scope, categoryCode) };
  });
  const rows = yield* nativeRows(yield* Effect.forEach(request.products, productRow, { concurrency: 1 }));
  const { items, revision } = yield* writeRows(
    context,
    { kind: 'product', rows, sourceRequestDigest: computeCanonicalValueHash(request) },
    { items: [], revision: request.expectedRevision },
  );
  return yield* response(context, company, items, revision);
});

/** CoreMedia verifies content signatures, decoded byte limits, and renditions before it binds the image to the product. */
export const executeSymmyDemoMediaUpload = Effect.fn('SymmyDemoCatalog.media')(function* media(
  context: SymmyDemoCatalogContext,
  request: SymmyDemoMediaUploadRequest,
) {
  const company = yield* requireScope(context);
  const payload = yield* decodeCommand(
    { _tag: 'ChangeProductImages', change: { _tag: 'Upload', image: request.image }, id: request.productId },
    request.expectedRevision,
    computeCanonicalValueHash(request),
  );
  const result = yield* write(context, payload, 'media:0');
  if (
    result.image === undefined ||
    !isMediaImageReference(result.image) ||
    result.entityIds.length !== 1 ||
    String(result.entityIds[0]) !== String(request.productId)
  ) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  return yield* response(
    context,
    company,
    [{ entityId: request.productId, image: result.image, index: 0, outcome: 'APPLIED', revision: result.revision }],
    result.revision,
  );
});

export type SymmyDemoCatalogProblem = SymmyIngressProblem | typeof ownerProblemSchema.Type;
