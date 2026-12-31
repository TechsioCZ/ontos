import { Effect, Option, Schema } from 'effect';
import { ActionPermissionCheckError } from './errors.ts';
import { TargetModuleKeySchema, TargetResourceIdSchema } from './string-schemas.ts';
import {
  decodeActionCommandV2,
  freezeActionCommandV2,
  rebindRegisteredActionCommandV2,
  rebindImageScopeV2,
} from '../access/approvals/action-command-v2.ts';
import type { ActionCommandV2 } from '../access/approvals/action-command-v2.ts';
import { ActionInvocationRefSchema } from '../access/approvals/execution.ts';
import { ActionKeySchema } from '../access/approvals/frozen-command.ts';
import { proposalIdForInvocation } from '../access/approvals/proposal-invocation-id.ts';
import { CommandDigestSchema, LegalEntityIdSchema, PrincipalIdSchema, TenantIdSchema } from '../access/ids.ts';
import { isImageProvider } from '../media/asset-storage.ts';
import { MediaAssetIdSchema } from '../media/identity.ts';
import { imageStageOwner } from '../media/image-stage.ts';
import { MEDIA_IMAGE_LIMITS, MEDIA_IMAGE_MIME_TYPES, MediaImageUploadSchema } from '../media/media-image-contract.ts';
import { mediaStoreUnavailable } from '../media/media-store-unavailable.ts';
import type { MediaStoreUnavailable } from '../media/media-store-unavailable.ts';
import type { ProposalImageBinding } from '../media/proposal-image.ts';
import type { OperationalScope } from '../operations/context.ts';
import { computeActionRequestHash, computeCanonicalValueHash } from './canonical-value-hash.ts';
import { getRegisteredActionCommandReader } from './definition.ts';
import type { AnyActionRegistration } from './definition.ts';

const part = (maximum: number) =>
  Schema.Struct({
    byteSize: Schema.Int.check(Schema.isBetween({ maximum, minimum: 1 })),
    height: MediaImageUploadSchema.fields.full.fields.height,
    mimeType: Schema.Literals(MEDIA_IMAGE_MIME_TYPES),
    sha256: CommandDigestSchema,
    width: MediaImageUploadSchema.fields.full.fields.width,
  });
const Target = Schema.Struct({
  linkKind: Schema.NonEmptyString,
  moduleKey: TargetModuleKeySchema,
  resourceId: TargetResourceIdSchema,
  resourceType: Schema.NonEmptyString,
});
const Binding = Schema.Struct({
  actionKey: ActionKeySchema,
  full: part(MEDIA_IMAGE_LIMITS.fullMaxBytes),
  legalEntityId: LegalEntityIdSchema,
  mediaAssetId: MediaAssetIdSchema,
  originalRequestHash: CommandDigestSchema,
  ownerTargetHash: CommandDigestSchema,
  proposalInvocationId: ActionInvocationRefSchema,
  provider: Schema.String.check(Schema.makeFilter(isImageProvider)),
  requesterPrincipalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
  thumbnail: Schema.optionalKey(part(MEDIA_IMAGE_LIMITS.thumbnailMaxBytes)),
});
// Only frozen storage reads this schema. The three HTTP and direct RUN schemas still require actual uploads.
const imageFormat = 'core.image-proposal/1';
const Reference = Schema.Struct({
  binding: Binding,
  filename: MediaImageUploadSchema.fields.filename,
  format: Schema.Literal(imageFormat),
  target: Target,
});
const decodeReference = Schema.decodeUnknownEffect(Reference, { onExcessProperty: 'error' });

const refused = () => mediaStoreUnavailable('Invalid registered proposal image');

// Follow the registration's exact path. Neither an encoded command nor a caller chooses the path.
const slot = Effect.fn('ImageProposal.slot')(function* imageSlot(
  payload: Schema.Json,
  path: readonly string[],
): Effect.fn.Return<
  {
    readonly replace: (image: Schema.Json) => Schema.Json;
    readonly value: Schema.Json;
    readonly withoutImage: Schema.Json;
  },
  MediaStoreUnavailable
> {
  const [head, ...rest] = path;
  const record = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(payload).pipe(
    Effect.mapError(mediaStoreUnavailable),
  );
  if (head === undefined || !Object.hasOwn(record, head)) {
    return yield* refused();
  }

  const value = record[head];
  if (value === undefined) {
    return yield* refused();
  }
  if (rest.length === 0) {
    const { [head]: _removed, ...withoutImage } = record;
    return { replace: (image: Schema.Json) => ({ ...record, [head]: image }), value, withoutImage };
  }
  const child = yield* slot(value, rest);
  return {
    replace: (image: Schema.Json) => ({ ...record, [head]: child.replace(image) }),
    value: child.value,
    withoutImage: { ...record, [head]: child.withoutImage },
  };
});

export interface ImageCommand {
  readonly command: ActionCommandV2;
  readonly registration: AnyActionRegistration;
  readonly scope: OperationalScope;
}

/** Only these company-scoped, scope-targeted Actions hash the complete canonical payload with no record target. */
export const originalImageRequestHash = (command: ActionCommandV2, requesterPrincipalId: string) =>
  computeActionRequestHash({
    actionKey: command.actionKey,
    normalizedPayload: command.payload,
    owningModuleKey: command.owningModuleKey,
    principal: { ...command.scope, principalId: requesterPrincipalId },
    schemaVersion: command.schemaVersion,
    target: {},
  });

export const selectProposalImage = Effect.fn('ImageProposal.select')(function* selectProposalImage(
  input: ImageCommand & { readonly proposalInvocationId: string },
  requesterPrincipalId: string = input.scope.principalId,
) {
  const { command, proposalInvocationId, registration, scope } = input;
  const owner = getRegisteredActionCommandReader(registration)?.proposalImage;
  if (owner === undefined) {
    return Option.none();
  }
  yield* rebindRegisteredActionCommandV2(input);
  const selection = yield* owner.select(command.payload, proposalInvocationId);
  if (Option.isNone(selection)) {
    return Option.none();
  }
  const { mediaAssetId, target, upload } = selection.value;
  const field = yield* slot(command.payload, owner.path);
  if (
    command.targetBinding !== 'scope' ||
    command.legalEntityScope === 'forbidden' ||
    scope.legalEntityId === undefined ||
    registration.descriptor.responseConstraintKey !== undefined ||
    target.moduleKey !== command.owningModuleKey ||
    target.tenantOnly === true ||
    computeCanonicalValueHash(field.value) !== computeCanonicalValueHash(upload)
  ) {
    return yield* refused();
  }
  const intent = {
    actionKey: command.actionKey,
    legalEntityId: scope.legalEntityId,
    mediaAssetId,
    originalRequestHash: originalImageRequestHash(command, requesterPrincipalId),
    ownerTargetHash: imageStageOwner(target),
    proposalInvocationId,
    requesterPrincipalId,
    target,
    tenantId: scope.tenantId,
    upload,
  };
  return Option.some({ field, intent, preflight: owner.preflight(command.payload, scope) });
});

/** The binding must come from verifiedProposalImage, never from the wire. This projection grants no authority. */
export const projectProposalImage = Effect.fn('ImageProposal.project')(function* projectProposalImage(
  input: ImageCommand,
  binding: ProposalImageBinding,
  requesterPrincipalId: string = input.scope.principalId,
) {
  const selected = yield* selectProposalImage(
    { ...input, proposalInvocationId: binding.proposalInvocationId },
    requesterPrincipalId,
  );
  if (Option.isNone(selected)) {
    return yield* refused();
  }
  const { field, intent } = selected.value;
  const { target, upload, ...identity } = intent;
  const { full: _full, provider: _provider, thumbnail: _thumbnail, ...actual } = binding;
  if (computeCanonicalValueHash(identity) !== computeCanonicalValueHash(actual)) {
    return yield* refused();
  }
  const reference = yield* decodeReference({
    binding,
    filename: upload.filename,
    format: imageFormat,
    target,
  }).pipe(Effect.mapError(mediaStoreUnavailable));
  const command = yield* decodeActionCommandV2({ ...input.command, payload: field.replace(reference) });
  const commandDigest = yield* Effect.fromResult(freezeActionCommandV2(command));
  return {
    command,
    commandDigest,
    proposalId: proposalIdForInvocation(reference.binding.tenantId, reference.binding.proposalInvocationId),
  };
});

/** Metadata only, never a resolver for direct execution. Revalidate the original codec after approved readback. */
export const readProposalImageReference = Effect.fn('ImageProposal.reference')(function* readProposalImageReference(
  input: ImageCommand,
) {
  const { command, registration, scope } = input;
  const owner = getRegisteredActionCommandReader(registration)?.proposalImage;
  if (owner === undefined) {
    return yield* refused();
  }
  const field = yield* slot(command.payload, owner.path);
  const reference = yield* decodeReference(field.value).pipe(Effect.mapError(mediaStoreUnavailable));
  yield* rebindImageScopeV2(input);
  const { binding, target } = reference;
  const identity = yield* Effect.try({
    catch: mediaStoreUnavailable,
    try: () => owner.validateFrozen(field.withoutImage, binding.proposalInvocationId, scope),
  });
  if (
    identity === undefined ||
    identity.mediaAssetId !== binding.mediaAssetId ||
    computeCanonicalValueHash(identity.target) !== computeCanonicalValueHash(target) ||
    computeCanonicalValueHash(reference) !== computeCanonicalValueHash(field.value) ||
    binding.actionKey !== command.actionKey ||
    registration.descriptor.actionKey !== command.actionKey ||
    target.moduleKey !== command.owningModuleKey ||
    binding.ownerTargetHash !== imageStageOwner(target) ||
    binding.tenantId !== scope.tenantId ||
    binding.legalEntityId !== scope.legalEntityId ||
    command.scope.tenantId !== binding.tenantId ||
    command.scope.legalEntityId !== binding.legalEntityId
  ) {
    return yield* refused();
  }
  const commandDigest = yield* Effect.fromResult(freezeActionCommandV2(command));
  return {
    ...reference,
    commandDigest,
    proposalId: proposalIdForInvocation(binding.tenantId, binding.proposalInvocationId),
    replace: field.replace,
  };
});

export const imageCommandFailure = (cause: unknown) =>
  Object.defineProperty(
    new ActionPermissionCheckError({
      code: 'action_permission_check_failed',
      reason: 'The image proposal does not match the registered owner',
    }),
    'cause',
    { value: cause },
  );
/** Only for an already integrity-checked frozen record. Never use as an input or RUN decoder. */
export const rebindFrozenAction = Effect.fn('ImageProposal.rebindFrozen')(function* rebindFrozen(input: ImageCommand) {
  const owner = getRegisteredActionCommandReader(input.registration)?.proposalImage;
  if (owner !== undefined) {
    const field = yield* Effect.option(slot(input.command.payload, owner.path));
    if (Option.isSome(field) && Schema.is(Schema.Struct({ format: Schema.Literal(imageFormat) }))(field.value.value)) {
      const reference = yield* readProposalImageReference(input).pipe(Effect.mapError(imageCommandFailure));
      return Option.some(reference);
    }
    if (Option.isSome(field) && Schema.is(MediaImageUploadSchema)(field.value.value)) {
      return yield* imageCommandFailure('An inline upload is not a frozen image');
    }
  }
  yield* rebindRegisteredActionCommandV2(input);
  return Option.none();
});
