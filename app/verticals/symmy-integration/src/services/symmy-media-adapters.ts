import { executeAssignCatalogMediaWithAuthorization } from '@app/catalog/api/assign-catalog-media-action-client';
import { executeCatalogMediaCurrentWithAuthorization } from '@app/catalog/api/catalog-media-current-client';
import { executeRemoveCatalogMediaWithAuthorization } from '@app/catalog/api/remove-catalog-media-action-client';
import { executeReorderCatalogMediaWithAuthorization } from '@app/catalog/api/reorder-catalog-media-action-client';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Clock, Data, Effect, Layer, Match, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';

import { SymmyCatalogPricingInventoryReceiptSchema } from '../../shared/domain/symmy-catalog-pricing-inventory-intents.ts';
import type { SymmyExecutionOutcome } from '../../shared/domain/symmy-job-execution.ts';
import { symmyOwnerOperationRequirementKey } from '../../shared/domain/symmy-owner-operation-requirements.ts';
import { SYMMY_PRODUCT_REASON } from '../../shared/domain/symmy-product-batch.ts';
import { SymmyProductMediaIntentSchema } from '../../shared/domain/symmy-product-media.ts';
import type { SymmyProductMediaIntent } from '../../shared/domain/symmy-product-media.ts';
import { uuidFromDigest } from '../persistence/derived-identity.ts';
import { assignCatalogMediaOperation, catalogMediaOperations } from '../persistence/symmy-product-media-plan.ts';
import type {
  SymmyEffectAdapter,
  SymmyEffectAdapterInput,
  SymmyMediaAssets,
  SymmyOriginalEffectRecovery,
} from './symmy-effect-adapters.service.ts';
import { SymmyImageFetch } from './symmy-image-fetch.service.ts';
import { SymmyMediaAdapters } from './symmy-media-adapters.registry.ts';
import {
  SymmyJobWorkerError,
  symmyJobWorkerContinued,
  symmyJobWorkerDelegationFailure,
  symmyJobWorkerInvalid,
  symmyJobWorkerUnavailable,
} from './symmy-job-worker-error.ts';
import { SymmyMediaUploads } from './symmy-media-upload.service.ts';
import { awaitsWorkloadBinding } from './symmy-owner-answer-settles.ts';

const catalogAudience = 'catalog';
const catalogModule = 'commerce.catalog';
/** The only purpose this adapter assigns, removes or orders; every other assignment is left alone. */
const galleryPurpose = 'GALLERY';
const mediaModule = 'core.media';
const mediaResourceType = 'core.media.asset';
const currentRead = 'commerce.catalog.api.catalog-media-current';
/** A full gallery replaced and reordered takes sixty commands; more means Catalog is not converging. */
const maximumCommands = 100;
/**
 * A delivery starts further steps until `startWorkBeforeMs` and is over this long after it: the delivery budget of
 * the job worker less its step start budget. What is then left of the claim lease covers the request in flight and
 * the settlement, so no fetch or gallery write outlives the claim.
 */
const deliveryEndAfterLastStartMs = 10_000;
const publicationConcurrency = 4;

const [assignOperation, reorderOperation, removeOperation] = catalogMediaOperations;

/** What Catalog holds in one place of the Product's images: every purpose shares one order without gaps. */
interface HeldMedia {
  readonly assignment: {
    readonly assignmentId: string;
    readonly order: number;
    readonly purpose: string;
    readonly resourceRef: { readonly moduleId: string; readonly resourceId: string };
  };
}

/** What one gallery command changes: the next one is decided from what Catalog holds after it. */
export type SymmyGalleryCommand = Data.TaggedEnum<{
  Assign: { readonly assetId: string; readonly order: number };
  Remove: { readonly assignmentId: string };
  Reorder: { readonly assignmentId: string; readonly order: number };
}>;
const galleryCommand = Data.taggedEnum<SymmyGalleryCommand>();

const galleryOf = (ordered: readonly HeldMedia[]) =>
  ordered.flatMap(({ assignment }) =>
    assignment.purpose === galleryPurpose && assignment.resourceRef.moduleId === mediaModule ? [assignment] : [],
  );

/**
 * The next command that brings the gallery to the wanted assets in their order, or none when it already is: first
 * every image that is not wanted (or wanted once and held twice) goes, then every missing one is added behind the
 * gallery, then one image at a time is moved to the place of the first one that is out of order.
 */
export const nextSymmyGalleryCommand = (
  ordered: readonly HeldMedia[],
  wanted: readonly string[],
): Option.Option<SymmyGalleryCommand> => {
  const gallery = galleryOf(ordered);
  const wantedAssets = new Set(wanted);
  const seen = new Set<string>();
  for (const { assignmentId, resourceRef } of gallery) {
    if (!wantedAssets.has(resourceRef.resourceId) || seen.has(resourceRef.resourceId)) {
      return Option.some(galleryCommand.Remove({ assignmentId }));
    }
    seen.add(resourceRef.resourceId);
  }
  const missing = wanted.find((assetId) => !seen.has(assetId));
  if (missing !== undefined) {
    // Behind the last gallery image: an order Catalog always accepts, whatever other purposes hold.
    return Option.some(galleryCommand.Assign({ assetId: missing, order: (gallery.at(-1)?.order ?? 0) + 1 }));
  }
  const position = wanted.findIndex((assetId, index) => gallery[index]?.resourceRef.resourceId !== assetId);
  const place = gallery[position];
  const moved = gallery.find(({ resourceRef }) => resourceRef.resourceId === wanted[position]);
  return place === undefined || moved === undefined
    ? Option.none()
    : Option.some(galleryCommand.Reorder({ assignmentId: moved.assignmentId, order: place.order }));
};

/** The images as Catalog holds them once it accepted a command, the way its own assign, remove and reorder place them. */
const afterCommand = (
  ordered: readonly HeldMedia[],
  command: SymmyGalleryCommand,
  assignmentId: string,
): readonly HeldMedia[] => {
  const others = ordered.filter(({ assignment }) => assignment.assignmentId !== assignmentId);
  const placed = Match.value(command).pipe(
    Match.tag('Assign', ({ assetId, order }) => {
      const resourceRef = { moduleId: mediaModule, resourceId: assetId };
      return others.toSpliced(order - 1, 0, {
        assignment: { assignmentId, order, purpose: galleryPurpose, resourceRef },
      });
    }),
    Match.tag('Remove', () => others),
    Match.tag('Reorder', ({ order }) =>
      others.toSpliced(order - 1, 0, ...ordered.filter(({ assignment }) => assignment.assignmentId === assignmentId)),
    ),
    Match.exhaustive,
  );
  return placed.map(({ assignment }, index) => ({ assignment: { ...assignment, order: index + 1 } }));
};

const digestOf = (value: string) => Hex.encode(sha256(utf8ToBytes(value)));

/** The last path segment as a plain file name; Core Media refuses separators and control characters. */
export const symmyImageFileName = (url: string): string => {
  const segment =
    URL.parse(url)
      ?.pathname.split('/')
      .findLast((part) => part.length > 0) ?? '';
  const name = segment
    .replaceAll(/%[\dA-Fa-f]{2}/gu, '_')
    .replaceAll(/[^\w.-]/gu, '_')
    .slice(-150);
  return /^\.*$/u.test(name) ? 'image' : name;
};

const productRefOf = Effect.fn('SymmyMediaAdapters.productRef')(function* productRefOf(
  input: SymmyEffectAdapterInput,
  parent: SymmyProductMediaIntent['parent'],
): Effect.fn.Return<ProductRef, SymmyJobWorkerError> {
  const dependency = input.dependencies.find(
    ({ effect, itemKey }) => itemKey === parent.itemKey && effect.effectKey === parent.effectKey,
  );
  if (dependency?.state !== 'settled') {
    return yield* symmyJobWorkerInvalid();
  }
  const receipt = yield* Option.fromUndefinedOr(dependency.ownerReceipt).pipe(
    Option.flatten,
    Option.getOrUndefined,
    Schema.decodeUnknownEffect(SymmyCatalogPricingInventoryReceiptSchema.members[0]),
    Effect.mapError(symmyJobWorkerInvalid),
  );
  return receipt.productRef.tenantId === input.effect.ref.occurrence.record.route.tenantId
    ? receipt.productRef
    : yield* symmyJobWorkerInvalid();
});

interface Services {
  readonly crypto: SecureRandom.SecureRandom['Service'];
  readonly images: SymmyImageFetch['Service'];
  readonly uploads: SymmyMediaUploads['Service'];
}

interface Resolved {
  readonly assetIds: readonly string[];
  /** Whether an image is left out for good: not an image, too large or on an address that may not be reached. */
  readonly refused: boolean;
}

interface ResolvingImages extends Resolved {
  /** Whether this attempt stored an image, so a later attempt has less to do. */
  readonly stored: boolean;
}

interface ImageToStore {
  /** The asset this URL was recorded as and that can no longer be served. */
  readonly replacedAssetId?: string | undefined;
  readonly sources: readonly string[];
  readonly url: string;
  readonly urlDigest: string;
}

/** One image URL fetched, stored and recorded; none when it may never be stored. */
const storeImage = Effect.fn('SymmyMediaAdapters.storeImage')(function* storeImage(
  input: SymmyEffectAdapterInput,
  mediaAssets: SymmyMediaAssets,
  services: Services,
  image: ImageToStore,
) {
  const { route } = input.effect.ref.occurrence.record;
  const fetched = yield* services.images.fetch(image.url, image.sources).pipe(
    Effect.map(Option.some),
    Effect.catchTags({
      SymmyImageRefused: () => Effect.succeedNone,
      SymmyImageUnavailable: (failure) => failure.pipe(symmyJobWorkerUnavailable, Effect.fail),
    }),
  );
  if (Option.isNone(fetched)) {
    return Option.none<string>();
  }
  const { bytes, mimeType, sha256: contentSha256 } = fetched.value;
  // A replacement is a new attempt: under the old key Core Media would answer the asset that is being replaced.
  const attempt = [route.integrationRouteId, image.urlDigest, contentSha256, image.replacedAssetId ?? ''];
  const assetId = yield* services.uploads
    .store({
      bytes,
      contentSha256,
      fileName: symmyImageFileName(image.url),
      idempotencyKey: digestOf(attempt.join('\u0000')),
      mimeType,
      tenantId: route.tenantId,
    })
    .pipe(
      Effect.map(Option.some),
      Effect.catchTag('SymmyMediaUploadError', (failure) =>
        failure.reason === 'REJECTED' ? Effect.succeedNone : failure.pipe(symmyJobWorkerUnavailable, Effect.fail),
      ),
    );
  if (Option.isNone(assetId)) {
    return assetId;
  }
  return Option.some(
    yield* mediaAssets.record({
      assetId: assetId.value,
      contentSha256,
      replacedAssetId: image.replacedAssetId,
      routeId: route.integrationRouteId,
      url: image.url,
      urlDigest: image.urlDigest,
    }),
  );
});

/**
 * Stores one image within what is left of this delivery. Once the time to start more work is over and this attempt
 * already stored something, or once the delivery is over, the effect continues in the next delivery.
 */
const storeImageInTime = Effect.fn('SymmyMediaAdapters.storeImageInTime')(function* storeImageInTime(
  input: SymmyEffectAdapterInput,
  mediaAssets: SymmyMediaAssets,
  services: Services,
  { stored, ...image }: ImageToStore & { readonly stored: boolean },
) {
  const { startWorkBeforeMs } = input;
  const storing = storeImage(input, mediaAssets, services, image);
  if (startWorkBeforeMs === undefined) {
    return yield* storing;
  }
  const now = yield* Clock.currentTimeMillis;
  const remaining = startWorkBeforeMs + deliveryEndAfterLastStartMs - now;
  if (remaining <= 0 || (stored && now >= startWorkBeforeMs)) {
    return yield* symmyJobWorkerContinued();
  }
  // Started late, an image that does not finish says nothing about its source, so it spends no retry.
  const overtime = now >= startWorkBeforeMs ? symmyJobWorkerContinued : symmyJobWorkerUnavailable;
  return yield* storing.pipe(Effect.timeoutOrElse({ duration: remaining, orElse: () => Effect.fail(overtime()) }));
});

interface ImageResolution {
  /** The assets recorded for URLs that can no longer be served. */
  readonly gone: ReadonlyMap<string, string>;
  readonly input: SymmyEffectAdapterInput;
  readonly mediaAssets: SymmyMediaAssets;
  /** The URLs recorded as an asset that Core Media just published again. */
  readonly published: ReadonlyMap<string, string>;
  readonly services: Services;
  readonly sources: readonly string[];
}

/** One more image of the list: the asset the route already knows it as, or the one stored now. */
const resolveImage = Effect.fn('SymmyMediaAdapters.resolveImage')(function* resolveImage(
  { gone, input, mediaAssets, published, services, sources }: ImageResolution,
  soFar: ResolvingImages,
  url: string,
) {
  const known = published.get(url);
  if (known !== undefined) {
    return { ...soFar, assetIds: [...soFar.assetIds, known] };
  }
  const image = {
    replacedAssetId: gone.get(url),
    sources,
    stored: soFar.stored,
    url,
    urlDigest: digestOf(url),
  };
  return Option.match(yield* storeImageInTime(input, mediaAssets, services, image), {
    onNone: (): ResolvingImages => ({ ...soFar, refused: true }),
    onSome: (assetId): ResolvingImages => ({ ...soFar, assetIds: [...soFar.assetIds, assetId], stored: true }),
  });
});

/** What the route recorded for one URL, published again so that a grant revoked by hand is restored. */
const publishKnown = Effect.fn('SymmyMediaAdapters.publishKnown')(function* publishKnown(
  input: SymmyEffectAdapterInput,
  mediaAssets: SymmyMediaAssets,
  uploads: SymmyMediaUploads['Service'],
  url: string,
) {
  const { integrationRouteId: routeId, tenantId } = input.effect.ref.occurrence.record.route;
  const known = yield* mediaAssets.lookup({ routeId, urlDigest: digestOf(url) });
  if (Option.isNone(known)) {
    return { assetId: known, served: false, url };
  }
  const served = yield* uploads
    .publish({ assetId: known.value, tenantId })
    .pipe(Effect.mapError(symmyJobWorkerUnavailable));
  return { assetId: known, served, url };
});

/**
 * The assets of the images, in order. One delivery starts only so much work: once it stored something and the time to
 * start more is over, the effect continues in the next delivery from what is recorded.
 */
const resolveImages = Effect.fn('SymmyMediaAdapters.resolveImages')(function* resolveImages(
  input: SymmyEffectAdapterInput,
  intent: SymmyProductMediaIntent,
  services: Services,
): Effect.fn.Return<Resolved, SymmyJobWorkerError> {
  const { mediaAssets } = input;
  if (mediaAssets === undefined) {
    return yield* symmyJobWorkerInvalid();
  }
  const recorded = yield* Effect.forEach(
    intent.images,
    (url) => publishKnown(input, mediaAssets, services.uploads, url),
    { concurrency: publicationConcurrency },
  );
  const published = new Map<string, string>();
  const gone = new Map<string, string>();
  for (const { assetId, served, url } of recorded) {
    if (Option.isSome(assetId)) {
      (served ? published : gone).set(url, assetId.value);
    }
  }
  const resolution = { gone, input, mediaAssets, published, services, sources: intent.sources };
  const resolved = yield* Effect.reduce(
    intent.images,
    (): ResolvingImages => ({ assetIds: [], refused: false, stored: false }),
    (soFar, url) => resolveImage(resolution, soFar, url),
  );
  return { assetIds: [...new Set(resolved.assetIds)], refused: resolved.refused };
});

interface GalleryOperation {
  readonly declarationKey: string;
  readonly entrypointKey: string;
  /** Only the gallery read is a company's; the commands are Tenant-wide. */
  readonly legalEntityId?: string;
}

const gatewayFor = Effect.fn('SymmyMediaAdapters.gateway')(function* gatewayFor(
  input: SymmyEffectAdapterInput,
  { declarationKey, entrypointKey, legalEntityId }: GalleryOperation,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { context } = input;
  // Galleries are written by the durable job only.
  if (context === undefined) {
    return yield* symmyJobWorkerInvalid();
  }
  const requestCorrelation = yield* crypto.uuidV4();
  let subject: GatewayDelegationSubject = {
    _tag: 'RegisteredWorkload',
    context,
    declarationKey,
    operationRequirementKey: symmyOwnerOperationRequirementKey('worker', entrypointKey),
  };
  if (legalEntityId !== undefined) {
    subject = { ...subject, legalEntityId };
  }
  const gateway = yield* acquireDelegatedGatewayContext(
    {
      audience: catalogAudience,
      callingAppId: 'symmy-integration',
      legalEntityScope: legalEntityId === undefined ? 'tenant' : 'subject',
      requestCorrelation,
      subject,
    },
    crypto,
  ).pipe(Effect.catch(symmyJobWorkerDelegationFailure));
  return {
    credential: gateway.authorization,
    options: { baseUrl: gateway.apiBaseUrl, compositionRevision: gateway.compositionRevision },
    requestCorrelation,
  };
});

const problemStatus = Schema.Struct({ status: Schema.Int });
type Refusal = Extract<SymmyExecutionOutcome['status'], 'denied' | 'invalid' | 'unresolved'>;
/** The owner answers that settle the effect; every other failure, a moved revision included, is retried. */
const settledStatuses: ReadonlyMap<number, Refusal> = new Map([
  [400, 'invalid'],
  [401, 'denied'],
  [403, 'denied'],
  [404, 'unresolved'],
  [422, 'invalid'],
]);

/** What every command of one gallery states besides its own change. */
interface GalleryChange {
  readonly evidenceRefs: readonly [string];
  readonly expectedSetRevision: number;
  readonly reason: string;
  readonly subjectRef: ProductRef;
}

const assignImage = Effect.fn('SymmyMediaAdapters.assign')(function* assignImage(
  input: SymmyEffectAdapterInput,
  change: GalleryChange,
  { assetId, order }: { readonly assetId: string; readonly order: number },
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { effectId } = input.effect.ref;
  const setRevision = change.expectedSetRevision;
  const payload = {
    ...change,
    assignmentId: uuidFromDigest(computeCanonicalValueHash({ assetId, effectId, setRevision })),
    order,
    purpose: galleryPurpose,
    resourceKind: 'MEDIA' as const,
    resourceRef: {
      moduleId: mediaModule,
      resourceId: assetId,
      resourceType: mediaResourceType,
      tenantId: change.subjectRef.tenantId,
    },
  };
  const wire = yield* gatewayFor(
    input,
    { declarationKey: 'commerce.catalog.catalog-media.assign', entrypointKey: assignOperation.entrypointKey },
    crypto,
  );
  return yield* executeAssignCatalogMediaWithAuthorization(payload, wire.credential, wire.requestCorrelation, {
    ...wire.options,
    idempotencyKey: computeCanonicalValueHash({ effectId, payload }),
  });
});

const removeImage = Effect.fn('SymmyMediaAdapters.remove')(function* removeImage(
  input: SymmyEffectAdapterInput,
  change: GalleryChange,
  assignmentId: string,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const payload = { ...change, assignmentId };
  const wire = yield* gatewayFor(
    input,
    { declarationKey: 'commerce.catalog.catalog-media.remove', entrypointKey: removeOperation.entrypointKey },
    crypto,
  );
  return yield* executeRemoveCatalogMediaWithAuthorization(payload, wire.credential, wire.requestCorrelation, {
    ...wire.options,
    idempotencyKey: computeCanonicalValueHash({ effectId: input.effect.ref.effectId, payload }),
  });
});

const reorderImage = Effect.fn('SymmyMediaAdapters.reorder')(function* reorderImage(
  input: SymmyEffectAdapterInput,
  change: GalleryChange,
  { assignmentId, order }: { readonly assignmentId: string; readonly order: number },
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const payload = { ...change, assignmentId, order };
  const wire = yield* gatewayFor(
    input,
    { declarationKey: 'commerce.catalog.catalog-media.reorder', entrypointKey: reorderOperation.entrypointKey },
    crypto,
  );
  return yield* executeReorderCatalogMediaWithAuthorization(payload, wire.credential, wire.requestCorrelation, {
    ...wire.options,
    idempotencyKey: computeCanonicalValueHash({ effectId: input.effect.ref.effectId, payload }),
  });
});

/** One Catalog command, keyed by its content: the same state states the same command again. */
const send = (
  input: SymmyEffectAdapterInput,
  command: SymmyGalleryCommand,
  subjectRef: ProductRef,
  setRevision: number,
  crypto: SecureRandom.SecureRandom['Service'],
) => {
  const change: GalleryChange = {
    evidenceRefs: [`symmy-media:${input.effect.ref.effectId}`],
    expectedSetRevision: setRevision,
    reason: SYMMY_PRODUCT_REASON,
    subjectRef,
  };
  return Match.value(command).pipe(
    Match.tag('Assign', (assigned) => assignImage(input, change, assigned, crypto)),
    Match.tag('Remove', ({ assignmentId }) => removeImage(input, change, assignmentId, crypto)),
    Match.tag('Reorder', (moved) => reorderImage(input, change, moved, crypto)),
    Match.exhaustive,
  );
};

const readGallery = Effect.fn('SymmyMediaAdapters.read')(function* readGallery(
  input: SymmyEffectAdapterInput,
  target: ProductRef,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  if (input.legalEntityId === undefined) {
    return yield* symmyJobWorkerInvalid();
  }
  const wire = yield* gatewayFor(
    input,
    {
      declarationKey: 'commerce.catalog.catalog-media-current.read',
      entrypointKey: currentRead,
      legalEntityId: input.legalEntityId,
    },
    crypto,
  );
  return yield* executeCatalogMediaCurrentWithAuthorization(
    { target },
    wire.credential,
    wire.requestCorrelation,
    wire.options,
  );
});

interface Convergence {
  readonly commands: number;
  readonly done: boolean;
  readonly ordered: readonly HeldMedia[];
  readonly setRevision: number;
}

/** Unless the gallery already is the wanted one, the next command towards it and the gallery after that command. */
const convergeStep = Effect.fn('SymmyMediaAdapters.convergeStep')(function* convergeStep(
  input: SymmyEffectAdapterInput,
  { productRef, wanted }: { readonly productRef: ProductRef; readonly wanted: readonly string[] },
  soFar: Convergence,
  crypto: SecureRandom.SecureRandom['Service'],
) {
  if (soFar.done) {
    return soFar;
  }
  const next = nextSymmyGalleryCommand(soFar.ordered, wanted);
  if (Option.isNone(next)) {
    return { ...soFar, done: true };
  }
  // The first command of a delivery is always sent, so a long gallery progresses however late the delivery started it.
  const { startWorkBeforeMs } = input;
  if (
    soFar.commands > 0 &&
    startWorkBeforeMs !== undefined &&
    (yield* Clock.currentTimeMillis) >= startWorkBeforeMs + deliveryEndAfterLastStartMs
  ) {
    return yield* symmyJobWorkerContinued();
  }
  const result = yield* send(input, next.value, productRef, soFar.setRevision, crypto);
  // A parked proposal wrote nothing; a command that asks for no proposal never gets one.
  if (!('setRevision' in result)) {
    return yield* symmyJobWorkerUnavailable();
  }
  return {
    commands: soFar.commands + 1,
    done: false,
    ordered: afterCommand(soFar.ordered, next.value, result.assignmentId),
    setRevision: result.setRevision,
  };
});

/**
 * Commands until the gallery is the wanted one, and answers whether it had to write anything. The gallery is read once:
 * Catalog accepts a command only at the revision it names, so each answer proves the gallery is the read one with the
 * commands of this delivery applied. A change somebody else made in between is refused, and the retry reads again.
 */
const converge = Effect.fn('SymmyMediaAdapters.converge')(function* converge(
  input: SymmyEffectAdapterInput,
  productRef: ProductRef,
  wanted: readonly string[],
  crypto: SecureRandom.SecureRandom['Service'],
) {
  const { ordered, setRevision } = yield* readGallery(input, productRef, crypto);
  const { commands, done } = yield* Effect.reduce(
    Array.from({ length: maximumCommands + 1 }, (_, index) => index),
    (): Convergence => ({ commands: 0, done: false, ordered, setRevision }),
    (soFar) => convergeStep(input, { productRef, wanted }, soFar, crypto),
  );
  return done ? commands > 0 : yield* symmyJobWorkerUnavailable();
});

const outcomeOf = (
  input: SymmyEffectAdapterInput,
  status: 'accepted_change' | 'accepted_no_change' | 'denied' | 'invalid' | 'unresolved',
): SymmyExecutionOutcome => ({ effectId: input.effect.ref.effectId, owner: catalogModule, status });

/**
 * Stores the images Core Media does not hold yet, then makes the Product's gallery those assets in that order. A
 * repeated attempt reads what is recorded and what Catalog holds, so it completes the same gallery and writes nothing
 * twice. An image that may never be stored is left out and answered `invalid`; when none of the named images can be,
 * the gallery is not touched.
 */
const executeGallery = Effect.fn('SymmyMediaAdapters.execute')(function* executeGallery(
  input: SymmyEffectAdapterInput,
  services: Services,
) {
  const intent = yield* Schema.decodeUnknownEffect(SymmyProductMediaIntentSchema)(input.effect.intent).pipe(
    Effect.mapError(symmyJobWorkerInvalid),
  );
  if (!input.canExecuteNewEffects) {
    return yield* symmyJobWorkerInvalid();
  }
  const [productRef, { assetIds, refused }] = yield* Effect.all(
    [productRefOf(input, intent.parent), resolveImages(input, intent, services)],
    { concurrency: 1 },
  );
  if (refused && assetIds.length === 0) {
    return outcomeOf(input, 'invalid');
  }
  return yield* converge(input, productRef, assetIds, services.crypto).pipe(
    Effect.map((changed) => {
      if (refused) {
        return outcomeOf(input, 'invalid');
      }
      return outcomeOf(input, changed ? 'accepted_change' : 'accepted_no_change');
    }),
    Effect.catch((error) => {
      // The worker's own answers, a continuation among them, are not an owner's.
      if (Schema.is(SymmyJobWorkerError)(error)) {
        return Effect.fail(error);
      }
      if (awaitsWorkloadBinding(input.context)(error)) {
        return Effect.fail(symmyJobWorkerUnavailable(error));
      }
      return Option.match(
        Schema.decodeUnknownOption(problemStatus)(error).pipe(
          Option.flatMap(({ status }) => Option.fromUndefinedOr(settledStatuses.get(status))),
        ),
        {
          onNone: () => Effect.fail(symmyJobWorkerUnavailable(error)),
          onSome: (status) => Effect.succeed(outcomeOf(input, status)),
        },
      );
    }),
  );
});

export const SymmyMediaAdaptersLive = Layer.effect(
  SymmyMediaAdapters,
  Effect.gen(function* makeMediaAdapters() {
    const crypto = yield* SecureRandom.SecureRandom;
    const images = yield* SymmyImageFetch;
    const uploads = yield* SymmyMediaUploads;
    const services = { crypto, images, uploads };
    const adapter: SymmyEffectAdapter = {
      execute: (input) => executeGallery(input, services),
      operation: assignCatalogMediaOperation,
      // The effect converges to one state, so an interrupted attempt is simply run again.
      recover: (input) =>
        Effect.succeed<SymmyOriginalEffectRecovery>({
          status: input.canExecuteNewEffects ? 'retry_original_key' : 'unavailable',
        }),
    };
    return { adapters: [adapter] };
  }),
);
