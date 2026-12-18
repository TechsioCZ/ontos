// ERP documents of an order in Core Media: the PDF the integrator files for a document of an imported order, stored
// and linked to the order inside the merchandise Action transaction, and the governed delivery of that PDF to staff,
// and to the storefront for the order's own shopper only.
import { readLinkedMediaDocument, storeLinkedMediaDocument, unlinkMediaFromResource } from '@app/core-runtime';
import type { MediaStoreUnavailable, MediaUploadRejected, ScopedTransactionExecutor } from '@app/core-runtime';
import { MediaAssetIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type {
  Order,
  OrderErpDocumentFile,
  OrderErpDocumentKind,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { and, eq } from 'drizzle-orm';
import { Effect, Match, Option } from 'effect';
import type { OrderErpDocumentFiled } from '../../shared/actions/apply-command.ts';
import { MerchandiseLifecycleConflict } from '../../shared/errors/merchandise-lifecycle-conflict.ts';
import { MerchandisePersistenceUnavailable } from '../../shared/errors/merchandise-persistence-unavailable.ts';
import { orders } from '../database/schema.ts';
import { decodeOrderDocument, query, whereScope } from './merchandise-store.ts';
import type { StoreScope } from './merchandise-store.ts';
import { orderErpDocumentFiled } from './order-erp-state.ts';

/** Where an order's ERP documents are linked in Core Media. */
export const orderErpDocumentTarget = (orderId: string) => ({
  linkKind: 'erp_document',
  moduleKey: 'demo.merchandise',
  resourceId: orderId,
  resourceType: 'order',
});

const conflict = (reason: string) =>
  new MerchandiseLifecycleConflict({ code: 'merchandise_lifecycle_conflict', reason });
const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new MerchandisePersistenceUnavailable({
      code: 'merchandise_persistence_unavailable',
      reason: 'Merchandise persistence is temporarily unavailable',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

const rejectionReasons = {
  media_content_invalid: 'Soubor dokladu není platný base64.',
  media_too_large: 'Soubor dokladu je větší než 2 MiB.',
  media_type_unsupported: 'Doklad musí být PDF.',
} satisfies Readonly<Record<MediaUploadRejected['code'], string>>;

/** Core refuses what is no PDF or too large; the integrator learns why. */
const mediaFailure = (failure: MediaStoreUnavailable | MediaUploadRejected) =>
  Match.value(failure).pipe(
    Match.tag('MediaStoreUnavailable', unavailable),
    Match.tag('MediaUploadRejected', ({ code }) => conflict(rejectionReasons[code])),
    Match.exhaustive,
  );

/**
 * Stores the filed PDF in Core Media linked to the order (the invocation names a new asset; the same content already
 * linked is reused) and decides the order's ERP view after it. A replaced file of the same document is unlinked.
 */
export const fileOrderErpDocument = Effect.fn('Merchandise.fileOrderErpDocument')(function* fileOrderErpDocument(
  transaction: ScopedTransactionExecutor,
  input: {
    readonly actionInvocationId: string;
    readonly filed: OrderErpDocumentFiled;
    readonly order: Order;
    readonly principalId: string;
  },
) {
  const target = orderErpDocumentTarget(input.order.id);
  const stored = yield* storeLinkedMediaDocument(transaction, {
    actionInvocationId: input.actionInvocationId,
    ingestionSource: 'integration',
    mediaAssetId: input.actionInvocationId,
    principalId: input.principalId,
    target,
    upload: input.filed.file,
  }).pipe(Effect.mapError(mediaFailure));
  const file: OrderErpDocumentFile = {
    byteSize: stored.byteSize,
    contentSha256: stored.contentSha256,
    filename: stored.filename,
    mediaAssetId: MediaAssetIdSchema.make(stored.mediaAssetId),
  };
  const decision = yield* orderErpDocumentFiled(input.order, input.filed.document, file);
  const replaced = Match.value(decision).pipe(
    Match.tag('Apply', ({ replacedMediaAssetId }) => replacedMediaAssetId),
    Match.tag('Unchanged', () => Option.none<string>()),
    Match.exhaustive,
  );
  if (Option.isSome(replaced)) {
    yield* unlinkMediaFromResource(transaction, { mediaAssetIds: [replaced.value], target }).pipe(
      Effect.mapError(mediaFailure),
    );
  }
  return { decision, file };
});

/** Which document of which order is asked for, and for the storefront the order's secret submission id. */
export interface OrderErpDocumentRequest {
  /** The storefront's proof that the shopper owns the order; staff reads carry none. */
  readonly clientRequestId?: string | undefined;
  readonly kind: OrderErpDocumentKind;
  readonly number: string;
  readonly orderId: string;
  readonly storefront: boolean;
}

/**
 * The PDF of one document of an order, when the order lists the document with a file and Core Media serves it linked to
 * the order. A storefront read finds only a storefront order of the shopper who placed it (its secret submission id),
 * never a removed one; staff, decided by their grants, read any order of the company.
 */
export const readOrderErpDocument = Effect.fn('Merchandise.readOrderErpDocument')(function* readOrderErpDocument(
  transaction: ScopedTransactionExecutor,
  store: StoreScope,
  request: OrderErpDocumentRequest,
) {
  if (request.storefront && request.clientRequestId === undefined) {
    return Option.none();
  }
  const [row] = yield* query(
    transaction
      .select({ document: orders.document })
      .from(orders)
      .where(
        and(
          whereScope(orders, store),
          eq(orders.id, request.orderId),
          eq(orders.removed, false),
          ...(request.storefront
            ? [eq(orders.channel, 'STOREFRONT'), eq(orders.clientRequestId, request.clientRequestId ?? '')]
            : []),
        ),
      )
      .limit(1),
  ).pipe(Effect.mapError(unavailable));
  if (row === undefined) {
    return Option.none();
  }
  const order = yield* decodeOrderDocument(row.document).pipe(Effect.mapError(unavailable));
  const file = order.erpState?.documents?.find(
    (document) => document.kind === request.kind && document.number === request.number,
  )?.file;
  if (file === undefined) {
    return Option.none();
  }
  return yield* readLinkedMediaDocument(transaction, {
    mediaAssetId: file.mediaAssetId,
    target: orderErpDocumentTarget(order.id),
  }).pipe(Effect.mapError(unavailable));
});
