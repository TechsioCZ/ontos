// Product photos in Core Media: the side effects of a gallery change inside the merchandise Action transaction, and
// the governed delivery of one product photo. The gallery order and the photo library themselves stay product state.
import {
  prepareLinkedMediaImage,
  selectLinkedMediaRendition,
  relinkMediaToResource,
  storeLinkedMediaImage,
} from '@app/core-runtime';
import type { MediaImageUpload } from '@app/core-runtime/media/image-contract';
import type {
  ActionServicePreparationContext,
  MediaRendition,
  MediaStoreUnavailable,
  MediaUploadRejected,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { eq } from 'drizzle-orm';
import { DateTime, Effect, Equal, Match, Option, Predicate, Schema } from 'effect';
import { ChangeProductImagesPayloadSchema } from '../../shared/actions/apply-command.ts';
import { ImportSourceCatalogPayloadSchema } from '../../shared/actions/import-source-catalog.ts';
import type { MerchandiseCommandPayload, ProductImageChange } from '../../shared/actions/apply-command.ts';
import {
  PRODUCT_IMAGE_LINK,
  appendImage,
  mediaAssetIdOf,
  mediaImageReference,
  removeImage,
  reorderGallery,
  restoreImage,
  setGallery,
  shownPhotosOf,
} from '@app/merchandise-storefront-contracts/product-images';
import type { Product } from '@app/merchandise-storefront-contracts/merchandise-model';
import { MerchandiseLifecycleConflict } from '../../shared/errors/merchandise-lifecycle-conflict.ts';
import { MerchandisePersistenceUnavailable } from '../../shared/errors/merchandise-persistence-unavailable.ts';
import { MerchandiseNotFound } from '../../shared/errors/merchandise-not-found.ts';
import { MerchandiseRevisionConflict } from '../../shared/errors/merchandise-revision-conflict.ts';
import { products } from '../database/schema.ts';
import { loadHead, loadProducts } from './merchandise-store.ts';
import type { StoreScope } from './merchandise-store.ts';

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

const target = (productId: string) => ({ ...PRODUCT_IMAGE_LINK, resourceId: productId });

export type PreparedProductImage = NonNullable<ActionServicePreparationContext['approvedImage']>;

// Removing the registered image field does not relax the operation, source digest or version contracts.
const galleryCommand = ChangeProductImagesPayloadSchema.fields.command.fields;
const FrozenGallery = Schema.Struct({
  ...ChangeProductImagesPayloadSchema.fields,
  command: Schema.Struct({ ...galleryCommand, change: Schema.Struct({ _tag: Schema.Literals(['Stage', 'Upload']) }) }),
});
const FrozenSource = Schema.Struct({
  ...ImportSourceCatalogPayloadSchema.fields,
  command: Schema.Struct({
    _tag: galleryCommand._tag,
    change: Schema.TaggedStruct('Upload', {}),
    id: galleryCommand.id,
  }),
});
const validInvocation = Schema.is(Schema.String.check(Schema.isUUID()));
const validateFrozen = (schema: typeof FrozenGallery | typeof FrozenSource) => {
  const decode = Schema.decodeUnknownOption(schema, { onExcessProperty: 'error' });
  const encode = Schema.encodeOption(schema);
  return (payload: Schema.Json, proposalInvocationId: string) => {
    const decoded = decode(payload);
    return Option.isSome(decoded) &&
      validInvocation(proposalInvocationId) &&
      Equal.equals(payload, Option.getOrUndefined(encode(decoded.value)))
      ? { mediaAssetId: proposalInvocationId, target: target(decoded.value.command.id) }
      : undefined;
  };
};

export const productImageProposal = {
  path: ['command', 'change', 'image'] as const,
  // The decoded command supplies the product ID. PROPOSE permits neither querying that product nor changing it.
  preflight: (_payload: MerchandiseCommandPayload, { scope }: Pick<ActionServicePreparationContext, 'scope'>) =>
    scope.legalEntityId === undefined ? Effect.fail(unavailable()) : Effect.void,
  select: ({ command }: MerchandiseCommandPayload, proposalInvocationId: string) =>
    Predicate.isTagged(command, 'ChangeProductImages') &&
    (Predicate.isTagged(command.change, 'Stage') || Predicate.isTagged(command.change, 'Upload'))
      ? { mediaAssetId: proposalInvocationId, target: target(command.id), upload: command.change.image }
      : undefined,
  validateFrozen: validateFrozen(FrozenGallery),
};

export const sourceImageProposal = { ...productImageProposal, validateFrozen: validateFrozen(FrozenSource) };

/** Core rejects only content the browser already refused; a forged or damaged upload is a plain conflict. */
const mediaFailure = (failure: MediaStoreUnavailable | MediaUploadRejected) =>
  Match.value(failure).pipe(
    Match.tag('MediaStoreUnavailable', unavailable),
    Match.tag('MediaUploadRejected', () => conflict('Obrázek nelze uložit')),
    Match.exhaustive,
  );

/** Reject an absent target, stale product edit or stale source request before sending bytes. The locked write rechecks both. */
export const prepareProductImage = Effect.fn('Merchandise.prepareProductImage')(function* prepareProductImage(
  context: ActionServicePreparationContext,
  change: Extract<ProductImageChange, { readonly _tag: 'Stage' | 'Upload' }>,
  {
    expectedRevision,
    expectedUpdatedAt,
    productId,
  }: {
    readonly expectedRevision: number;
    readonly expectedUpdatedAt: DateTime.Utc | undefined;
    readonly productId: string;
  },
) {
  const { legalEntityId, tenantId } = context.scope;
  if (legalEntityId === undefined || context.authorizeMediaStage === undefined) {
    return yield* unavailable();
  }
  yield* context.authorizeMediaStage;
  const scope = { legalEntityId, tenantId };
  // Approval keeps the proposal's asset identity. The executing invocation still owns the link.
  const mediaAssetId = context.approvedImage?.mediaAssetId ?? context.actionInvocationId;
  yield* context.transaction(
    Effect.fn('Merchandise.checkProduct')(function* checkProduct(transaction) {
      if (context.scope.authMethod === 'api_key' && Predicate.isTagged(change, 'Upload')) {
        const head = yield* loadHead(transaction, scope).pipe(Effect.mapError(unavailable));
        if (head?.revision !== expectedRevision) {
          return yield* new MerchandiseRevisionConflict({
            code: 'merchandise_revision_conflict',
            reason: 'Merchandise changed; refresh before another operation',
          });
        }
      }
      const [row] = yield* loadProducts(transaction, scope, eq(products.id, productId), { variants: false }).pipe(
        Effect.mapError(unavailable),
      );
      if (row === undefined) {
        return yield* new MerchandiseNotFound({ code: 'merchandise_not_found', reason: 'Product does not exist' });
      }
      if (
        expectedUpdatedAt !== undefined &&
        DateTime.toEpochMillis(row.product.updatedAt) !== DateTime.toEpochMillis(expectedUpdatedAt)
      ) {
        return yield* new MerchandiseRevisionConflict({
          code: 'merchandise_revision_conflict',
          reason: 'The product changed; refresh before another edit',
        });
      }
      if (
        Predicate.isTagged(change, 'Upload') &&
        Option.isNone(appendImage(row.product.images ?? [], mediaImageReference(mediaAssetId)))
      ) {
        return yield* conflict('Produkt už má největší povolený počet obrázků');
      }
      return yield* Effect.void;
    }),
  );
  if (context.approvedImage !== undefined) {
    return context.approvedImage;
  }
  const prepared = yield* prepareLinkedMediaImage({
    ...scope,
    mediaAssetId,
    target: target(productId),
    upload: change.image,
  }).pipe(Effect.mapError(mediaFailure));
  return { mediaAssetId, prepared };
});

/** Stores an uploaded picture as a Core Media Asset linked to the product; its reference is `media:<invocation>`. */
const storeUploadedImage = (
  transaction: ScopedTransactionExecutor,
  input: {
    readonly actionInvocationId: string;
    readonly prepared: PreparedProductImage | undefined;
    readonly principalId: string;
    readonly product: Product;
  },
  image: MediaImageUpload,
) =>
  input.prepared === undefined
    ? Effect.fail(unavailable())
    : storeLinkedMediaImage(transaction, {
        actionInvocationId: input.actionInvocationId,
        ingestionSource: 'user',
        mediaAssetId: input.prepared.mediaAssetId,
        prepared: input.prepared.prepared,
        principalId: input.principalId,
        target: target(input.product.id),
        upload: image,
      }).pipe(Effect.mapError(mediaFailure));

/**
 * The gallery after one change. Uploads are stored and linked in Core Media before the product state changes; a removed
 * picture stays linked to the product as a photo of its library, so a variant can show it again; an undo links the same
 * sealed asset again. All in the caller's transaction.
 */
export const galleryAfterChange = Effect.fn('Merchandise.galleryAfterChange')(function* galleryAfterChange(
  transaction: ScopedTransactionExecutor,
  input: {
    readonly actionInvocationId: string;
    readonly change: ProductImageChange;
    readonly prepared: PreparedProductImage | undefined;
    readonly principalId: string;
    readonly product: Product;
  },
) {
  if (Predicate.isTagged(input.change, 'Stage')) {
    // Store for the draft only. A later Set publishes this reference to the gallery.
    const stored = yield* storeUploadedImage(transaction, input, input.change.image);
    return { _tag: 'Staged' as const, image: mediaImageReference(stored.mediaAssetId) };
  }
  const gallery = input.product.images ?? [];
  const link = target(input.product.id);
  const outcome: Option.Option<readonly string[]> = yield* Match.value(input.change).pipe(
    Match.tagsExhaustive({
      Remove: ({ image }) => Effect.succeed(removeImage(gallery, image)),
      Reorder: ({ images }) => Effect.succeed(reorderGallery(gallery, images)),
      Restore: Effect.fn('Merchandise.restoreGalleryImage')(function* restore({ image, position }) {
        const assetId = mediaAssetIdOf(image);
        if (Option.isNone(assetId)) {
          return restoreImage(gallery, image, position);
        }
        const relinked = yield* relinkMediaToResource(transaction, {
          actionInvocationId: input.actionInvocationId,
          mediaAssetId: assetId.value,
          principalId: input.principalId,
          target: link,
        }).pipe(Effect.mapError(mediaFailure));
        return relinked ? restoreImage(gallery, image, position) : Option.none();
      }),
      Set: Effect.fn('Merchandise.setGallery')(function* set({ images }) {
        const next = setGallery(gallery, images);
        if (Option.isNone(next)) {
          return next;
        }
        // A picture that joins the gallery is an asset of this company (usually one `Stage` stored for it).
        const joining = next.value.filter((reference) => !gallery.includes(reference));
        const linked = yield* Effect.reduce(
          joining,
          () => true,
          (allLinked: boolean, image: string) => {
            const assetId = mediaAssetIdOf(image);
            return !allLinked || Option.isNone(assetId)
              ? Effect.succeed(false)
              : relinkMediaToResource(transaction, {
                  actionInvocationId: input.actionInvocationId,
                  mediaAssetId: assetId.value,
                  principalId: input.principalId,
                  target: link,
                }).pipe(Effect.mapError(mediaFailure));
          },
        );
        return linked ? next : Option.none<readonly string[]>();
      }),
      Upload: Effect.fn('Merchandise.uploadGalleryImage')(function* upload({ image }) {
        if (input.prepared === undefined) {
          return yield* unavailable();
        }
        const next = appendImage(gallery, mediaImageReference(input.prepared.mediaAssetId));
        if (Option.isNone(next)) {
          return next;
        }
        yield* storeUploadedImage(transaction, input, image);
        return next;
      }),
    }),
  );
  if (Option.isNone(outcome)) {
    return yield* conflict(
      Predicate.isTagged(input.change, 'Upload') || Predicate.isTagged(input.change, 'Restore')
        ? 'Produkt už má největší povolený počet obrázků'
        : 'Obrázky produktu se mezitím změnily',
    );
  }
  return { _tag: 'Gallery' as const, images: outcome.value };
});

/**
 * Whether a media read may serve `image` of `product`. A storefront key reads a photo the product shows now (gallery,
 * main image or a variant's image) of a published, active, unarchived product. Staff, decided by their grants, also
 * read the earlier photos of its library.
 */
export const mediaReadAllowed = (
  product: {
    readonly active: boolean;
    readonly demoArchive?: unknown;
    readonly images?: readonly string[];
    readonly imageSrc?: string;
    readonly photoLibrary?: readonly string[];
    readonly published?: boolean;
    readonly variants?: readonly { readonly imageSrc?: string }[];
  },
  image: string,
  storefront: boolean,
): boolean =>
  storefront
    ? shownPhotosOf(product).includes(image) &&
      product.active &&
      product.published !== false &&
      product.demoArchive === undefined
    : shownPhotosOf(product).includes(image) || (product.photoLibrary ?? []).includes(image);

/** One rendition of a product photo `mediaReadAllowed` admits, when it is a Core Media Asset linked to the product. */
export const readProductImage = Effect.fn('Merchandise.readProductImage')(function* readProductImage(
  transaction: ScopedTransactionExecutor,
  store: StoreScope,
  input: {
    readonly image: string;
    readonly productId: string;
    readonly rendition: MediaRendition;
    readonly storefront: boolean;
  },
) {
  const assetId = mediaAssetIdOf(input.image);
  if (Option.isNone(assetId)) {
    return Option.none();
  }
  const [hydrated] = yield* loadProducts(transaction, store, eq(products.id, input.productId)).pipe(
    Effect.mapError(unavailable),
  );
  const product = hydrated?.product;
  if (product === undefined || !mediaReadAllowed(product, input.image, input.storefront)) {
    return Option.none();
  }
  return yield* selectLinkedMediaRendition(transaction, {
    mediaAssetId: assetId.value,
    rendition: input.rendition,
    target: target(product.id),
  }).pipe(Effect.mapError(unavailable));
});
