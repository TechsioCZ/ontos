// Core Media: the governed file store for images and documents that a module attaches to its own resources.
// Core owns the Media Asset (metadata, content identity, lifecycle), its stored renditions and the ResourceRef link.
// A module stores and links an image only inside its own Action transaction, and serves bytes only through a governed
// Read whose access evidence names the exact asset and content hash. Storage keys and asset identities stay internal.
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { Effect, Option, Predicate, Result } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64 } from 'effect/encoding';

import { mediaAssetRenditions, mediaAssets, mediaLinks } from '../db/schema.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import { refuseInsideDatabaseTransaction } from '../db/transaction-io-guard.ts';
import { sameAdmission, snapshot, validateImage } from './image-admission.ts';
import type { ValidatedRendition } from './image-admission.ts';
import { adoptApprovedImage } from './proposal-image.ts';
import type { ProposalPreparation } from './proposal-image.ts';
import { MEDIA_DOCUMENT_MAX_BYTES, detectDocumentMimeType } from './media-document-contract.ts';
import type { MediaDocumentMimeType, MediaDocumentUpload } from './media-document-contract.ts';
import { MEDIA_IMAGE_LIMITS, MEDIA_IMAGE_MIME_TYPES, detectImageMimeType } from './media-image-contract.ts';
import type { MediaImageMimeType, MediaImageUpload, MediaRendition } from './media-image-contract.ts';
import { mediaStoreUnavailable as unavailable } from './media-store-unavailable.ts';
import {
  assertImageReleased,
  imageObjectStorage,
  readMediaRenditionObject,
  sha256Hex,
  storeMediaRenditionObject,
} from './rendition-object.ts';
import { adoptImageStage, imageStageOwner, matchesReservation, reserveImageStage } from './image-stage.ts';
import { recordMediaStage, requireMediaStage } from './stage-admission.ts';
import { deriveMediaStorageKey } from './storage-key.ts';
import type { MediaIngestionSourceSchema } from './public-contract.ts';
import { MediaUploadRejected } from './media-upload-rejected.ts';

/** The module resource an asset is attached to (a ResourceRef without the tenant, which the scope supplies). */
export interface MediaLinkTarget {
  readonly linkKind: string;
  readonly moduleKey: string;
  readonly resourceId: string;
  readonly resourceType: string;
  /** A tenant-only owner must explicitly opt in. Its assets never match a company-scoped read. */
  readonly tenantOnly?: true;
}

type MediaTransaction = Pick<ScopedTransactionExecutor, 'insert' | 'scope' | 'select' | 'update'>;
type IngestionSource = typeof MediaIngestionSourceSchema.Type;

export interface StoredMediaImage {
  readonly byteSize: number;
  readonly contentSha256: string;
  readonly mediaAssetId: string;
  readonly mimeType: MediaImageMimeType;
}

export interface MediaRenditionContent {
  readonly contentBase64: string;
  readonly contentSha256: string;
  readonly mediaAssetId: string;
  readonly mimeType: MediaImageMimeType;
  readonly rendition: MediaRendition;
}

const rejected = (code: MediaUploadRejected['code'], reason: string) => new MediaUploadRejected({ code, reason });

const graphemes = new Intl.Segmenter();

/** Keeps a display name a person recognises; path separators and control characters never reach presentation. */
export const displayFilenameOf = (filename: string, fallback = 'obrazek'): string => {
  const base = filename.split(/[\\/]/u).at(-1) ?? '';
  // Control characters (C0 and DEL) never reach a display name.
  const cleaned = Array.from(graphemes.segment(base), ({ segment }) => segment)
    .filter((segment) => {
      const code = segment.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .trim();
  return cleaned === '' ? fallback : cleaned.slice(0, 200);
};

const insertLink = (
  transaction: MediaTransaction,
  input: {
    readonly actionInvocationId: string | undefined;
    readonly linkSource: IngestionSource;
    readonly mediaAssetId: string;
    readonly principalId: string | undefined;
    readonly target: MediaLinkTarget;
  },
) =>
  transaction
    .insert(mediaLinks)
    .values({
      actionInvocationId: input.actionInvocationId,
      linkedByPrincipalId: input.principalId,
      linkKind: input.target.linkKind,
      linkSource: input.linkSource,
      mediaAssetId: input.mediaAssetId,
      targetModuleKey: input.target.moduleKey,
      targetResourceId: input.target.resourceId,
      targetResourceType: input.target.resourceType,
      tenantId: transaction.scope.tenantId,
    })
    .pipe(Effect.mapError(unavailable), Effect.asVoid);

const activeLinkWhere = (transaction: MediaTransaction, target: MediaLinkTarget, mediaAssetIds: readonly string[]) =>
  and(
    eq(mediaLinks.tenantId, transaction.scope.tenantId),
    inArray(mediaLinks.mediaAssetId, [...mediaAssetIds]),
    eq(mediaLinks.targetModuleKey, target.moduleKey),
    eq(mediaLinks.targetResourceType, target.resourceType),
    eq(mediaLinks.targetResourceId, target.resourceId),
    eq(mediaLinks.linkKind, target.linkKind),
    isNull(mediaLinks.deletedAt),
  );

interface LinkedImageInput {
  readonly mediaAssetId: string;
  readonly target: MediaLinkTarget;
  readonly upload: MediaImageUpload;
}
export interface AdmittedImage extends LinkedImageInput {
  readonly legalEntityId: string | undefined;
  readonly tenantId: string;
}

// A private field cannot be recreated from a request, serialization or object spread. Nothing is cached globally.
const receiptIssuer = Symbol('core.media.image');
class ImageReceipt<Facts> {
  readonly #facts: Facts;
  constructor(key: typeof receiptIssuer, facts: Facts) {
    if (key !== receiptIssuer) {
      throw unavailable('Invalid image issuer');
    }
    this.#facts = facts;
  }
  static open<Value>(key: typeof receiptIssuer, token: ImageReceipt<Value> | ProposalPreparation): Value | undefined {
    return key === receiptIssuer && Predicate.isObject(token) && #facts in token ? token.#facts : undefined;
  }
}
interface VerifiedRendition extends Omit<ValidatedRendition, 'bytes'> {
  readonly byteSize: number;
  readonly mediaAssetId: string;
  readonly storageKey: string;
  readonly storageProvider: string;
  readonly tenantId: string;
}
interface Preparation {
  readonly admission: AdmittedImage;
  readonly stored: VerifiedRendition[] | undefined;
}
export type PreparedLinkedMediaImage = ImageReceipt<Preparation> | ProposalPreparation;
const receipt = (admission: AdmittedImage, stored?: VerifiedRendition[]): PreparedLinkedMediaImage =>
  new ImageReceipt(receiptIssuer, { admission, stored });

/** Runs only after owner admission, with no transaction. A rollback leaves immutable private objects for a retry. */
export const prepareLinkedMediaImage = Effect.fn('CoreMedia.prepareLinkedMediaImage')(function* prepareLinkedMediaImage(
  input: AdmittedImage,
) {
  yield* refuseInsideDatabaseTransaction('outbound-fetch', 'Core Media image preparation');
  const admission = snapshot(input);
  yield* requireMediaStage(admission);
  const { mediaAssetId, tenantId } = admission;
  const { full, renditions } = yield* validateImage(admission);
  const storage = yield* imageObjectStorage(tenantId);
  if (storage.conditionalCreate !== true) {
    return yield* unavailable('The image store must support conditional creation');
  }
  const reservation = {
    byteSize: full.bytes.byteLength,
    fullSha256: full.contentSha256,
    legalEntityId: admission.legalEntityId,
    mediaAssetId,
    mimeType: full.mimeType,
    owner: imageStageOwner(admission.target),
    provider: storage.providerId,
    tenantId,
    thumbnailSha256: renditions[1]?.contentSha256 ?? null,
    writerId: yield* Effect.try({ catch: unavailable, try: () => SecureRandom.uuidV4Unsafe() }),
  };
  const record = (phase: 'reserve' | 'reused' | 'verified') =>
    recordMediaStage(admission, (tx, invocationId) =>
      reserveImageStage(tx, reservation, invocationId, phase).pipe(Effect.andThen(() => assertImageReleased(tenantId))),
    );
  yield* record('reserve');
  yield* assertImageReleased(tenantId);
  const verified = yield* Effect.forEach(
    renditions,
    ({ bytes, ...metadata }) =>
      storeMediaRenditionObject(storage, { ...metadata, bytes, mediaAssetId, tenantId }).pipe(
        Effect.map((location) => ({ ...metadata, ...location, byteSize: bytes.byteLength, mediaAssetId, tenantId })),
      ),
    { concurrency: 1 },
  );
  // Every path rechecks release and owner authority under the reservation lock. A reused key proves its
  // bytes, not that only one writer exists: retain the outstanding identity without starting a clock.
  yield* assertImageReleased(tenantId);
  yield* record(verified.every(({ created }) => created) ? 'verified' : 'reused');
  yield* assertImageReleased(tenantId);
  return receipt(
    admission,
    verified.map(({ created: _created, ...stored }) => stored),
  );
});

/** Only the same pending stage can retry. A ready asset is never uploaded again. Recheck at commit. */
const existingImage = Effect.fn('CoreMedia.existingImage')(function* existingImage(
  transaction: MediaTransaction,
  input: AdmittedImage,
  lock: boolean,
  owner = imageStageOwner(input.target),
) {
  const { legalEntityId, mediaAssetId, tenantId } = input;
  const query = transaction
    .select({
      contentSha256: mediaAssets.contentSha256,
      disposed: mediaAssets.contentDisposalRequestedAt,
      imageStageOwner: mediaAssets.imageStageOwner,
      imageStageProvider: mediaAssets.imageStageProvider,
      imageStageThumbnailSha256: mediaAssets.imageStageThumbnailSha256,
      legalEntityId: mediaAssets.legalEntityId,
      processingStatus: mediaAssets.processingStatus,
      sealedAt: mediaAssets.sealedAt,
    })
    .from(mediaAssets)
    .where(and(eq(mediaAssets.tenantId, tenantId), eq(mediaAssets.mediaAssetId, mediaAssetId)))
    .limit(1);
  const [asset] = yield* (lock ? query.for('no key update') : query).pipe(Effect.mapError(unavailable));
  if (asset === undefined) {
    return Option.none<StoredMediaImage>();
  }
  const { full, renditions } = yield* validateImage(input);
  if (
    asset.disposed !== null ||
    asset.legalEntityId !== (legalEntityId ?? null) ||
    asset.contentSha256 !== full.contentSha256
  ) {
    return yield* rejected('media_content_invalid', 'The existing asset cannot accept this image');
  }
  if (
    asset.processingStatus === 'uploaded' &&
    asset.sealedAt === null &&
    asset.imageStageProvider !== null &&
    asset.imageStageOwner === owner &&
    asset.imageStageThumbnailSha256 === (renditions[1]?.contentSha256 ?? null)
  ) {
    // Inspection is not proof of storage. The retry must reacquire this exact reservation and verify every object.
    return Option.none<StoredMediaImage>();
  }
  if (asset.processingStatus !== 'ready' || asset.sealedAt === null) {
    return yield* rejected('media_content_invalid', 'The existing asset is not sealed');
  }
  const saved = yield* transaction
    .select({
      byteSize: mediaAssetRenditions.byteSize,
      contentSha256: mediaAssetRenditions.contentSha256,
      mimeType: mediaAssetRenditions.mimeType,
      rendition: mediaAssetRenditions.rendition,
    })
    .from(mediaAssetRenditions)
    .where(and(eq(mediaAssetRenditions.tenantId, tenantId), eq(mediaAssetRenditions.mediaAssetId, mediaAssetId)))
    .pipe(Effect.mapError(unavailable));
  if (
    saved.length !== renditions.length ||
    renditions.some(
      (entry) =>
        !saved.some(
          (row) =>
            row.rendition === entry.rendition &&
            row.contentSha256 === entry.contentSha256 &&
            row.mimeType === entry.mimeType &&
            row.byteSize === entry.bytes.byteLength,
        ),
    )
  ) {
    return yield* rejected('media_content_invalid', 'The existing renditions do not match this image');
  }
  return Option.some({
    byteSize: full.bytes.byteLength,
    contentSha256: full.contentSha256,
    mediaAssetId,
    mimeType: full.mimeType,
  } satisfies StoredMediaImage);
});

export const inspectLinkedMediaImage = Effect.fn('CoreMedia.inspectLinkedMediaImage')(function* inspectLinkedMediaImage(
  transaction: MediaTransaction,
  input: LinkedImageInput,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  const admission = snapshot({ ...input, legalEntityId, tenantId });
  yield* assertImageReleased(tenantId);
  const existing = yield* existingImage(transaction, admission, false);
  yield* assertImageReleased(tenantId);
  return Option.isSome(existing) ? Option.some(receipt(admission)) : Option.none<PreparedLinkedMediaImage>();
});

/** SQL only. Never accept a key, provider or digest supplied by the caller as upload evidence. */
export const storeLinkedMediaImage = Effect.fn('CoreMedia.storeLinkedMediaImage')(function* storeLinkedMediaImage(
  transaction: MediaTransaction,
  input: LinkedImageInput & {
    readonly actionInvocationId: string | undefined;
    readonly ingestionSource: 'import' | 'system' | 'user';
    readonly prepared: PreparedLinkedMediaImage;
    readonly principalId: string | undefined;
  },
) {
  const { legalEntityId, tenantId } = transaction.scope;
  const ordinary = ImageReceipt.open(receiptIssuer, input.prepared);
  const approved =
    ordinary === undefined
      ? yield* adoptApprovedImage(transaction, input.prepared, { ...input, legalEntityId, tenantId })
      : undefined;
  const proof = ordinary ?? approved;
  if (
    proof === undefined ||
    !('admission' in proof) ||
    !sameAdmission(proof.admission, { ...input, legalEntityId, tenantId })
  ) {
    return yield* rejected('media_content_invalid', 'Invalid image preparation');
  }
  const { admission, stored } = proof;
  const { mediaAssetId, target, upload } = admission;
  yield* assertImageReleased(tenantId);
  const existing = yield* existingImage(transaction, admission, true, approved?.owner);
  yield* assertImageReleased(tenantId);
  let result: StoredMediaImage;
  if (Option.isSome(existing)) {
    result = existing.value;
  } else {
    const full = stored?.[0];
    if (stored === undefined || full === undefined || full.rendition !== 'full') {
      return yield* unavailable('The admitted asset is no longer present');
    }
    const adopted = yield* transaction
      .update(mediaAssets)
      .set({
        ...adoptImageStage,
        displayFilename: displayFilenameOf(upload.filename),
        ingestedByPrincipalId: input.principalId,
        ingestionSource: input.ingestionSource,
        originalFilename: upload.filename,
        processingStatus: 'ready',
        sealedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(
        matchesReservation({
          byteSize: full.byteSize,
          fullSha256: full.contentSha256,
          legalEntityId,
          mediaAssetId,
          mimeType: full.mimeType,
          owner: approved?.owner ?? imageStageOwner(target),
          provider: full.storageProvider,
          tenantId,
          thumbnailSha256: stored[1]?.contentSha256 ?? null,
        }),
      )
      .returning({ mediaAssetId: mediaAssets.mediaAssetId })
      .pipe(Effect.mapError(unavailable));
    if (adopted.length !== 1) {
      return yield* unavailable('The image reservation is no longer available');
    }
    yield* transaction.insert(mediaAssetRenditions).values(stored).pipe(Effect.mapError(unavailable));
    result = { byteSize: full.byteSize, contentSha256: full.contentSha256, mediaAssetId, mimeType: full.mimeType };
  }
  const linked = yield* transaction
    .select({ mediaLinkId: mediaLinks.mediaLinkId })
    .from(mediaLinks)
    .where(activeLinkWhere(transaction, target, [mediaAssetId]))
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (linked.length === 0) {
    yield* insertLink(transaction, {
      actionInvocationId: input.actionInvocationId,
      linkSource: input.ingestionSource,
      mediaAssetId,
      principalId: input.principalId,
      target,
    });
  }
  return result;
});

/** Ends the active links of the assets to the target; the sealed assets and their evidence remain. */
export const unlinkMediaFromResource = Effect.fn('CoreMedia.unlinkMediaFromResource')(function* unlinkMedia(
  transaction: MediaTransaction,
  input: { readonly mediaAssetIds: readonly string[]; readonly target: MediaLinkTarget },
) {
  if (input.mediaAssetIds.length === 0) {
    return 0;
  }
  const rows = yield* transaction
    .update(mediaLinks)
    .set({ deletedAt: sql`now()` })
    .where(activeLinkWhere(transaction, input.target, input.mediaAssetIds))
    .returning({ mediaLinkId: mediaLinks.mediaLinkId })
    .pipe(Effect.mapError(unavailable));
  return rows.length;
});

/** Links an existing asset of the transaction's company to the target again (undo of a removal). */
export const relinkMediaToResource = Effect.fn('CoreMedia.relinkMediaToResource')(function* relinkMedia(
  transaction: MediaTransaction,
  input: {
    readonly actionInvocationId: string | undefined;
    readonly mediaAssetId: string;
    readonly principalId: string | undefined;
    readonly target: MediaLinkTarget;
  },
) {
  const { legalEntityId, tenantId } = transaction.scope;
  const asset = yield* transaction
    .select({ mediaAssetId: mediaAssets.mediaAssetId })
    .from(mediaAssets)
    .where(
      and(
        eq(mediaAssets.tenantId, tenantId),
        eq(mediaAssets.mediaAssetId, input.mediaAssetId),
        legalEntityId === undefined ? sql`false` : eq(mediaAssets.legalEntityId, legalEntityId),
        eq(mediaAssets.processingStatus, 'ready'),
        isNull(mediaAssets.contentDisposalRequestedAt),
        isNotNull(mediaAssets.sealedAt),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (asset.length === 0) {
    return false;
  }
  const linked = yield* transaction
    .select({ mediaLinkId: mediaLinks.mediaLinkId })
    .from(mediaLinks)
    .where(activeLinkWhere(transaction, input.target, [input.mediaAssetId]))
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (linked.length === 0) {
    yield* insertLink(transaction, { ...input, linkSource: 'user' });
  }
  return true;
});

/** Renditions of a ready asset of the company that is actively linked to the target: delivery never goes by id alone. */
const linkedRenditionWhere = (
  transaction: MediaTransaction,
  legalEntityId: string | undefined,
  input: { readonly mediaAssetId: string; readonly target: MediaLinkTarget },
  renditions: readonly MediaRendition[],
) =>
  and(
    eq(mediaAssetRenditions.tenantId, transaction.scope.tenantId),
    eq(mediaAssetRenditions.mediaAssetId, input.mediaAssetId),
    inArray(mediaAssetRenditions.rendition, [...renditions]),
    legalEntityId === undefined ? isNull(mediaAssets.legalEntityId) : eq(mediaAssets.legalEntityId, legalEntityId),
    eq(mediaAssets.processingStatus, 'ready'),
    isNull(mediaAssets.contentDisposalRequestedAt),
    isNotNull(mediaAssets.sealedAt),
    sql`exists (select 1 from ${mediaLinks} where ${activeLinkWhere(transaction, input.target, [input.mediaAssetId])})`,
  );

/** Only full dimensions, never the bytes, for a page of active links in the owner's exact scope. */
export const linkedImageDimensions = Effect.fn('CoreMedia.linkedImageDimensions')(function* dimensions(
  transaction: MediaTransaction,
  target: MediaLinkTarget,
  ids: readonly string[],
) {
  const { legalEntityId } = transaction.scope;
  if (ids.length === 0 || (legalEntityId === undefined) !== (target.tenantOnly === true)) {
    return [];
  }
  return yield* transaction
    .select({ height: mediaAssetRenditions.height, id: mediaAssets.mediaAssetId, width: mediaAssetRenditions.width })
    .from(mediaLinks)
    .innerJoin(
      mediaAssets,
      and(eq(mediaAssets.tenantId, mediaLinks.tenantId), eq(mediaAssets.mediaAssetId, mediaLinks.mediaAssetId)),
    )
    .innerJoin(
      mediaAssetRenditions,
      and(
        eq(mediaAssetRenditions.tenantId, mediaAssets.tenantId),
        eq(mediaAssetRenditions.mediaAssetId, mediaAssets.mediaAssetId),
      ),
    )
    .where(
      and(
        activeLinkWhere(transaction, target, ids),
        eq(mediaAssetRenditions.rendition, 'full'),
        eq(mediaAssets.processingStatus, 'ready'),
        isNull(mediaAssets.contentDisposalRequestedAt),
        isNotNull(mediaAssets.sealedAt),
        legalEntityId === undefined ? isNull(mediaAssets.legalEntityId) : eq(mediaAssets.legalEntityId, legalEntityId),
      ),
    )
    .pipe(Effect.mapError(unavailable));
});

interface SelectionInput {
  readonly mediaAssetId: string;
  readonly rendition: MediaRendition;
  readonly target: MediaLinkTarget;
}
const linkedRows = Effect.fn('CoreMedia.linkedRows')(function* linkedRows(
  transaction: MediaTransaction,
  input: SelectionInput,
) {
  const { legalEntityId } = transaction.scope;
  return yield* transaction
    .select({
      assetDigest: mediaAssets.contentSha256,
      assetKey: mediaAssets.storageKey,
      assetProvider: mediaAssets.storageProvider,
      assetSize: mediaAssets.byteSize,
      byteSize: mediaAssetRenditions.byteSize,
      contentBase64: sql<string | null>`encode(${mediaAssetRenditions.bytes}, 'base64')`,
      contentSha256: mediaAssetRenditions.contentSha256,
      mimeType: mediaAssetRenditions.mimeType,
      rendition: mediaAssetRenditions.rendition,
      sealedAt: mediaAssets.sealedAt,
      storageKey: mediaAssetRenditions.storageKey,
      storageProvider: mediaAssetRenditions.storageProvider,
    })
    .from(mediaAssetRenditions)
    .innerJoin(
      mediaAssets,
      and(
        eq(mediaAssets.tenantId, mediaAssetRenditions.tenantId),
        eq(mediaAssets.mediaAssetId, mediaAssetRenditions.mediaAssetId),
      ),
    )
    .where(
      linkedRenditionWhere(transaction, legalEntityId, input, [...new Set<MediaRendition>([input.rendition, 'full'])]),
    )
    .pipe(Effect.mapError(unavailable));
});
type SelectedRow = Effect.Success<ReturnType<typeof linkedRows>>[number];
interface Selection {
  readonly identity: { readonly mediaAssetId: string; readonly tenantId: string };
  readonly mimeType: MediaImageMimeType;
  readonly original: SelectedRow;
  readonly row: SelectedRow;
}
export type SelectedLinkedMediaRendition = ImageReceipt<Selection>;
// Types only, so that an owner's declarations can name what it holds; none can issue or open a receipt.
export type { ImageReceipt, Selection as LinkedMediaSelection };

/** Select only through the owner's active link, after its access checks. No object is opened in this transaction. */
export const selectLinkedMediaRendition = Effect.fn('CoreMedia.selectLinkedMediaRendition')(
  function* selectLinkedMediaRendition(transaction: MediaTransaction, input: SelectionInput) {
    const { legalEntityId, tenantId } = transaction.scope;
    if ((legalEntityId === undefined) !== (input.target.tenantOnly === true)) {
      return Option.none<SelectedLinkedMediaRendition>();
    }
    yield* assertImageReleased(tenantId);
    const rows = yield* linkedRows(transaction, input);
    const row = rows.find((candidate) => candidate.rendition === input.rendition) ?? rows[0];
    const mimeType = MEDIA_IMAGE_MIME_TYPES.find((type) => type === row?.mimeType);
    if (row === undefined || mimeType === undefined) {
      return Option.none<SelectedLinkedMediaRendition>();
    }
    const limit =
      row.rendition === 'thumbnail' ? MEDIA_IMAGE_LIMITS.thumbnailMaxBytes : MEDIA_IMAGE_LIMITS.fullMaxBytes;
    if (row.sealedAt === null || row.byteSize <= 0 || row.byteSize > limit) {
      return yield* unavailable('Invalid rendition metadata');
    }
    const identity = { mediaAssetId: input.mediaAssetId, tenantId: transaction.scope.tenantId };
    const original = rows.find((candidate) => candidate.rendition === 'full');
    if (
      original === undefined ||
      original.contentSha256 !== row.assetDigest ||
      BigInt(original.byteSize) !== row.assetSize ||
      row.storageProvider !== original.storageProvider
    ) {
      return yield* unavailable('Invalid full rendition identity');
    }
    return Option.some(new ImageReceipt<Selection>(receiptIssuer, { identity, mimeType, original, row }));
  },
);

/** Finish after commit. A missing thumbnail row may select full; a failed provider read never changes the selection. */
export const finishLinkedMediaRendition = Effect.fn('CoreMedia.finishLinkedMediaRendition')(
  function* finishLinkedMediaRendition(selection: Option.Option<SelectedLinkedMediaRendition>) {
    if (Option.isNone(selection)) {
      return Option.none<MediaRenditionContent>();
    }
    yield* refuseInsideDatabaseTransaction('outbound-fetch', 'Core Media image delivery');
    const facts = ImageReceipt.open(receiptIssuer, selection.value);
    if (facts === undefined || !('row' in facts) || facts.row.sealedAt === null) {
      return yield* unavailable('Invalid image selection');
    }
    const { identity, mimeType, original, row } = facts;
    const rendition = row.rendition === 'thumbnail' ? 'thumbnail' : 'full';
    let contentBase64: string;
    if (
      row.assetProvider === 'database' &&
      row.storageKey === null &&
      row.storageProvider === null &&
      row.contentBase64 !== null
    ) {
      yield* assertImageReleased(identity.tenantId);
      // A row still awaiting migration is authoritative. Never consult it after an object-store failure.
      contentBase64 = row.contentBase64.replaceAll('\n', '');
      const decoded = Base64.decode(contentBase64);
      if (
        Result.isFailure(decoded) ||
        decoded.success.byteLength !== row.byteSize ||
        detectImageMimeType(decoded.success) !== mimeType ||
        (yield* sha256Hex(decoded.success)) !== row.contentSha256
      ) {
        return yield* unavailable('Invalid stored rendition');
      }
    } else if (
      row.storageKey !== null &&
      row.storageProvider !== null &&
      row.contentBase64 === null &&
      row.assetProvider === row.storageProvider &&
      original.storageKey === row.assetKey &&
      row.assetKey === deriveMediaStorageKey(identity)
    ) {
      const bytes = yield* readMediaRenditionObject(yield* imageObjectStorage(identity.tenantId), {
        ...identity,
        byteSize: row.byteSize,
        contentSha256: row.contentSha256,
        mimeType,
        rendition,
        sealedAt: facts.row.sealedAt,
        storageKey: row.storageKey,
        storageProvider: row.storageProvider,
      });
      contentBase64 = Base64.encode(bytes);
    } else {
      return yield* unavailable('Ambiguous rendition storage');
    }
    return Option.some({
      contentBase64,
      contentSha256: row.contentSha256,
      mediaAssetId: identity.mediaAssetId,
      mimeType,
      rendition,
    } satisfies MediaRenditionContent);
  },
);

export interface StoredMediaDocument {
  readonly byteSize: number;
  readonly contentSha256: string;
  /** The display name Core keeps for the file (path and control characters removed). */
  readonly filename: string;
  readonly mediaAssetId: string;
  readonly mimeType: MediaDocumentMimeType;
}

export interface MediaDocumentContent {
  readonly contentBase64: string;
  readonly contentSha256: string;
  readonly filename: string;
  readonly mediaAssetId: string;
  readonly mimeType: MediaDocumentMimeType;
}

const validateDocument = Effect.fn('CoreMedia.validateDocument')(function* validateDocument(
  upload: MediaDocumentUpload,
) {
  const decoded = Base64.decode(upload.contentBase64);
  if (Result.isFailure(decoded) || decoded.success.byteLength === 0) {
    return yield* rejected('media_content_invalid', 'The document content is not valid base64');
  }
  const bytes = decoded.success;
  if (bytes.byteLength > MEDIA_DOCUMENT_MAX_BYTES) {
    return yield* rejected('media_too_large', `The document exceeds the ${MEDIA_DOCUMENT_MAX_BYTES} byte limit`);
  }
  const mimeType = detectDocumentMimeType(bytes);
  if (mimeType === undefined) {
    return yield* rejected('media_type_unsupported', 'Only PDF documents are accepted');
  }
  return { bytes, contentBase64: Base64.encode(bytes), contentSha256: yield* sha256Hex(bytes), mimeType };
});

/**
 * Validates an uploaded document (PDF only, by its signature; at most {@link MEDIA_DOCUMENT_MAX_BYTES}), stores it as a
 * sealed Media Asset of the transaction's company with its one `full` rendition, and links it to the target, all in the
 * caller's Action transaction. A document of the same content already linked to the target is returned as it is: the
 * same file delivered again is stored once.
 */
export const storeLinkedMediaDocument = Effect.fn('CoreMedia.storeLinkedMediaDocument')(function* storeDocument(
  transaction: MediaTransaction,
  input: {
    readonly actionInvocationId: string | undefined;
    readonly ingestionSource: IngestionSource;
    readonly mediaAssetId: string;
    readonly principalId: string | undefined;
    readonly target: MediaLinkTarget;
    readonly upload: MediaDocumentUpload;
  },
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return yield* rejected('media_content_invalid', 'Media requires a selected company');
  }
  const document = yield* validateDocument(input.upload);
  const [linked] = yield* transaction
    .select({ displayFilename: mediaAssets.displayFilename, mediaAssetId: mediaAssets.mediaAssetId })
    .from(mediaAssets)
    .innerJoin(
      mediaLinks,
      and(eq(mediaLinks.tenantId, mediaAssets.tenantId), eq(mediaLinks.mediaAssetId, mediaAssets.mediaAssetId)),
    )
    .where(
      and(
        eq(mediaAssets.tenantId, tenantId),
        eq(mediaAssets.legalEntityId, legalEntityId),
        eq(mediaAssets.contentSha256, document.contentSha256),
        eq(mediaAssets.mimeType, document.mimeType),
        eq(mediaAssets.processingStatus, 'ready'),
        eq(mediaLinks.targetModuleKey, input.target.moduleKey),
        eq(mediaLinks.targetResourceType, input.target.resourceType),
        eq(mediaLinks.targetResourceId, input.target.resourceId),
        eq(mediaLinks.linkKind, input.target.linkKind),
        isNull(mediaLinks.deletedAt),
      ),
    )
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (linked !== undefined) {
    return {
      byteSize: document.bytes.byteLength,
      contentSha256: document.contentSha256,
      filename: linked.displayFilename,
      mediaAssetId: linked.mediaAssetId,
      mimeType: document.mimeType,
    } satisfies StoredMediaDocument;
  }
  const filename = displayFilenameOf(input.upload.filename, 'doklad.pdf');
  yield* transaction
    .insert(mediaAssets)
    .values({
      byteSize: BigInt(document.bytes.byteLength),
      contentSha256: document.contentSha256,
      displayFilename: filename,
      ingestedByPrincipalId: input.principalId,
      ingestionSource: input.ingestionSource,
      legalEntityId,
      mediaAssetId: input.mediaAssetId,
      mimeType: document.mimeType,
      originalFilename: input.upload.filename,
      processingStatus: 'ready',
      sealedAt: sql`now()`,
      storageKey: `media-asset/${input.mediaAssetId}`,
      storageProvider: 'database',
      tenantId,
    })
    .pipe(Effect.mapError(unavailable));
  yield* transaction
    .insert(mediaAssetRenditions)
    .values({
      bytes: sql`decode(${document.contentBase64}, 'base64')`,
      byteSize: document.bytes.byteLength,
      contentSha256: document.contentSha256,
      mediaAssetId: input.mediaAssetId,
      mimeType: document.mimeType,
      rendition: 'full',
      tenantId,
    })
    .pipe(Effect.mapError(unavailable));
  yield* insertLink(transaction, {
    actionInvocationId: input.actionInvocationId,
    linkSource: input.ingestionSource,
    mediaAssetId: input.mediaAssetId,
    principalId: input.principalId,
    target: input.target,
  });
  return {
    byteSize: document.bytes.byteLength,
    contentSha256: document.contentSha256,
    filename,
    mediaAssetId: input.mediaAssetId,
    mimeType: document.mimeType,
  } satisfies StoredMediaDocument;
});

/** The stored bytes of one document actively linked to the target in the transaction's company; none otherwise. */
export const readLinkedMediaDocument = Effect.fn('CoreMedia.readLinkedMediaDocument')(function* readDocument(
  transaction: MediaTransaction,
  input: { readonly mediaAssetId: string; readonly target: MediaLinkTarget },
) {
  const { legalEntityId } = transaction.scope;
  if (legalEntityId === undefined) {
    return Option.none<MediaDocumentContent>();
  }
  const [row] = yield* transaction
    .select({
      contentBase64: sql<string>`encode(${mediaAssetRenditions.bytes}, 'base64')`,
      contentSha256: mediaAssetRenditions.contentSha256,
      filename: mediaAssets.displayFilename,
      mimeType: mediaAssetRenditions.mimeType,
    })
    .from(mediaAssetRenditions)
    .innerJoin(
      mediaAssets,
      and(
        eq(mediaAssets.tenantId, mediaAssetRenditions.tenantId),
        eq(mediaAssets.mediaAssetId, mediaAssetRenditions.mediaAssetId),
      ),
    )
    .where(linkedRenditionWhere(transaction, legalEntityId, input, ['full']))
    .limit(1)
    .pipe(Effect.mapError(unavailable));
  if (row === undefined || row.mimeType !== 'application/pdf') {
    return Option.none<MediaDocumentContent>();
  }
  return Option.some({
    // Postgres wraps encode() output every 76 characters.
    contentBase64: row.contentBase64.replaceAll('\n', ''),
    contentSha256: row.contentSha256,
    filename: row.filename,
    mediaAssetId: input.mediaAssetId,
    mimeType: row.mimeType,
  } satisfies MediaDocumentContent);
});
