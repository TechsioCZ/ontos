import { Effect, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { assignCatalogMediaAction } from '../../verticals/catalog/src/actions/assign-catalog-media.action.ts';
import { changeProductImagesAction } from '../../verticals/merchandise/src/actions/change-product-images.action.ts';
import { importSourceCatalogAction } from '../../verticals/merchandise/src/actions/import-source-catalog.action.ts';
import { inImageStore } from '../../packages/core-runtime/src/actions/proposal-image-flow.ts';
import {
  ImageObjectStorage,
  ObjectStorage,
  unconfiguredObjectStorage,
} from '../../packages/core-runtime/src/media/object-storage.ts';
import { decodeActionPayload } from '../../packages/core-runtime/src/actions/definition.ts';
import { principal } from '../../packages/core-runtime/tests/support/action-command-v2.ts';
import {
  decodeActionCommandV2,
  encodeActionCommandV2,
  resolveActionCommandV2,
  rebindRegisteredActionCommandV2,
} from '../../packages/core-runtime/src/access/approvals/action-command-v2.ts';
import {
  selectProposalImage,
  rebindFrozenAction,
  projectProposalImage,
  readProposalImageReference,
} from '../../packages/core-runtime/src/actions/proposal-image-reference.ts';
import type { ImageCommand } from '../../packages/core-runtime/src/actions/proposal-image-reference.ts';
import { computeCanonicalValueHash } from '../../packages/core-runtime/src/actions/canonical-value-hash.ts';

const scope = { ...principal, correlationId: 'proposal-reference' };
const proposalInvocationId = '00000000-0000-4000-8000-000000000022';
const assetId = '00000000-0000-4000-8000-000000000023';
const product = '00000000-0000-4000-8000-000000000024';
const upload = {
  filename: 'proposal.jpg',
  full: { contentBase64: '/9j/AQ==', height: 25, width: 20 },
  thumbnail: { contentBase64: '/9j/Ag==' },
};
const catalogPayload = {
  assignmentId: '00000000-0000-4000-8000-000000000025',
  evidenceRefs: ['document-review:1'],
  expectedSetRevision: 0,
  order: 1,
  purpose: 'PHOTO',
  reason: 'Synthetic registration proof',
  resourceKind: 'MEDIA',
  resourceRef: {
    moduleId: 'core.media',
    resourceId: assetId,
    resourceType: 'core.media.asset',
    tenantId: scope.tenantId,
  },
  subjectRef: {
    moduleId: 'commerce.catalog',
    resourceId: product,
    resourceType: 'commerce.catalog.product',
    tenantId: scope.tenantId,
  },
};
const galleryPayload = (change: Schema.Json) => ({
  command: { _tag: 'ChangeProductImages', change, id: product },
  expectedRevision: 2,
});
const provider = 'r2-image:0123456789abcdef';
const full = {
  byteSize: 4,
  height: 25,
  mimeType: 'image/jpeg',
  sha256: '2501302c0464719ae433103d7f70c01350d8dceee909f52197fe284905e20a96',
  width: 20,
} as const;
const thumbnail = {
  byteSize: 4,
  mimeType: 'image/jpeg',
  sha256: 'e5e81de05171c7a1cfcaf20763c22c006f68dd669ffc31ea1c903b9475af7665',
} as const;
const exercise = Effect.fn('Test.imageReference')(function* exercise(input: ImageCommand, expectedId: string) {
  const selected = Option.getOrThrow(yield* selectProposalImage({ ...input, proposalInvocationId }));
  yield* selected.preflight;
  const { target, upload: original, ...identity } = selected.intent;
  expect(original).toEqual(upload);
  expect(identity.mediaAssetId).toBe(expectedId);
  expect(target.resourceId).toBe(product);
  // Synthetic metadata tests the codec, not the storage attestation or the live dispatch path.
  const binding = { ...identity, full, provider, thumbnail };
  const projection = yield* projectProposalImage(input, binding);
  const encoded = Result.getOrThrow(encodeActionCommandV2(projection.command));
  const wire = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(encoded);
  for (const body of ['contentBase64', upload.full.contentBase64, upload.thumbnail.contentBase64]) {
    expect(wire).not.toContain(body);
  }
  const command = yield* decodeActionCommandV2(encoded);
  const frozen = { ...input, command };
  const reference = yield* readProposalImageReference(frozen);
  expect(reference.binding).toEqual(binding);
  expect(reference.commandDigest).toBe(projection.commandDigest);
  expect(reference.proposalId).toBe(projection.proposalId);
  // The reference is not a request, nor a direct RUN body. Only approval can restore the original owner codec.
  expect(Result.isFailure(yield* Effect.result(rebindRegisteredActionCommandV2(frozen)))).toBe(true);
  expect(reference.replace(original)).toEqual(input.command.payload);
  expect(Option.isSome(yield* rebindFrozenAction(frozen))).toBe(true);
  expect(Result.isFailure(yield* Effect.result(rebindFrozenAction(input)))).toBe(true);
  const approved = { ...input, scope: { ...input.scope, principalId: product } };
  expect(Result.isFailure(yield* Effect.result(projectProposalImage(approved, binding)))).toBe(true);
  const matched = yield* projectProposalImage(approved, binding, scope.principalId);
  expect(matched.commandDigest).toBe(projection.commandDigest);
  const renamed = yield* decodeActionCommandV2({
    ...command,
    payload: reference.replace({ ...original, filename: 'different.jpg' }),
  });
  expect(Result.isFailure(yield* Effect.result(projectProposalImage({ ...input, command: renamed }, binding)))).toBe(
    true,
  );
  const injected = yield* decodeActionCommandV2({
    ...command,
    payload: reference.replace({
      binding,
      filename: original.filename,
      format: 'core.image-proposal/1',
      full: original.full,
      target: {
        linkKind: target.linkKind,
        moduleKey: target.moduleKey,
        resourceId: target.resourceId,
        resourceType: target.resourceType,
      },
    }),
  });
  expect(Result.isFailure(yield* Effect.result(rebindFrozenAction({ ...input, command: injected })))).toBe(true);
  for (const changed of [
    { requesterPrincipalId: product },
    { mediaAssetId: product },
    { ownerTargetHash: 'e'.repeat(64) },
    { originalRequestHash: 'd'.repeat(64) },
    { tenantId: product },
    { legalEntityId: product },
    { actionKey: 'foreign.image.change' },
  ]) {
    expect(Result.isFailure(yield* Effect.result(projectProposalImage(input, { ...binding, ...changed })))).toBe(true);
  }
  const replaced = yield* projectProposalImage(input, { ...binding, thumbnail: { ...thumbnail, sha256: full.sha256 } });
  expect(replaced.commandDigest).not.toBe(projection.commandDigest);
  expect(
    Result.isFailure(
      yield* Effect.result(readProposalImageReference({ ...frozen, registration: { ...input.registration } })),
    ),
  ).toBe(true);
});

it.effect(
  'binds Catalog owner, typed product or variant target and caller-stable asset to the exact registered command',
  () =>
    Effect.gen(function* catalog() {
      const registration = assignCatalogMediaAction;
      for (const resourceType of ['commerce.catalog.product', 'commerce.catalog.variant']) {
        const payload = yield* decodeActionPayload(registration.descriptor.payloadSchema, {
          ...catalogPayload,
          subjectRef: { ...catalogPayload.subjectRef, resourceType },
          upload,
        });
        const command = yield* resolveActionCommandV2({ payload, registration, scope });
        yield* exercise({ command, registration, scope }, assetId);
      }
      const payload = yield* decodeActionPayload(registration.descriptor.payloadSchema, catalogPayload);
      const command = yield* resolveActionCommandV2({ payload, registration, scope });
      const hash = computeCanonicalValueHash(command);
      expect(yield* selectProposalImage({ command, proposalInvocationId, registration, scope })).toEqual(Option.none());
      expect(computeCanonicalValueHash(command)).toBe(hash);
    }),
);
it.effect('binds Merchandise Upload and Stage but leaves gallery-only commands intact', () =>
  Effect.gen(function* gallery() {
    const registration = changeProductImagesAction;
    for (const _tag of ['Upload', 'Stage']) {
      const payload = yield* decodeActionPayload(
        registration.descriptor.payloadSchema,
        galleryPayload({ _tag, image: upload }),
      );
      const command = yield* resolveActionCommandV2({ payload, registration, scope });
      yield* exercise({ command, registration, scope }, proposalInvocationId);
    }
    for (const change of [
      { _tag: 'Reorder', images: [] },
      { _tag: 'Remove', image: assetId },
      { _tag: 'Restore', image: assetId, position: 0 },
    ]) {
      const payload = yield* decodeActionPayload(registration.descriptor.payloadSchema, galleryPayload(change));
      const command = yield* resolveActionCommandV2({ payload, registration, scope });
      expect(yield* selectProposalImage({ command, proposalInvocationId, registration, scope })).toEqual(Option.none());
      expect(yield* rebindFrozenAction({ command, registration, scope })).toEqual(Option.none());
    }
  }),
);
it.effect('preserves ordered source request digest and import Upload-only restriction', () =>
  Effect.gen(function* source() {
    const registration = importSourceCatalogAction;
    const raw = { ...galleryPayload({ _tag: 'Upload', image: upload }), sourceRequestDigest: 'f'.repeat(64) };
    const payload = yield* decodeActionPayload(registration.descriptor.payloadSchema, raw);
    const command = yield* resolveActionCommandV2({ payload, registration, scope });
    yield* exercise({ command, registration, scope }, proposalInvocationId);
    expect(
      Result.isFailure(
        yield* Effect.result(
          decodeActionPayload(registration.descriptor.payloadSchema, {
            ...raw,
            ...galleryPayload({ _tag: 'Stage', image: upload }),
          }),
        ),
      ),
    ).toBe(true);
  }),
);

it.effect('requires the same dedicated conditional provider as the owner host, never ordinary storage alone', () =>
  Effect.gen(function* dedicatedStore() {
    const client = { ...unconfiguredObjectStorage, conditionalCreate: true as const, providerId: provider };
    let calls = 0;
    const run = inImageStore(
      Effect.sync(() => {
        calls += 1;
      }),
    );
    const ordinary = run.pipe(Effect.provideService(ObjectStorage, client));
    expect(Result.isFailure(yield* Effect.result(ordinary))).toBe(true);
    expect(
      Result.isFailure(yield* Effect.result(ordinary.pipe(Effect.provideService(ImageObjectStorage, { ...client })))),
    ).toBe(true);
    const unconditional = { ...unconfiguredObjectStorage, providerId: provider };
    expect(
      Result.isFailure(
        yield* Effect.result(
          run.pipe(
            Effect.provideService(ObjectStorage, unconditional),
            Effect.provideService(ImageObjectStorage, unconditional),
          ),
        ),
      ),
    ).toBe(true);
    expect(calls).toBe(0);
    yield* ordinary.pipe(Effect.provideService(ImageObjectStorage, client));
    expect(calls).toBe(1);
  }),
);
