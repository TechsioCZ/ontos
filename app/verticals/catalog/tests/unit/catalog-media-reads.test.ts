import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  catalogMediaAssignments,
  catalogMediaAssignmentSets,
  products,
  productVariants,
} from '../../src/database/schema.ts';
import { resolveActionCommandV2 } from '../../../../packages/core-runtime/src/access/approvals/action-command-v2.ts';
import { readProposalImageReference } from '../../../../packages/core-runtime/src/actions/proposal-image-reference.ts';
import { imageStageOwner } from '../../../../packages/core-runtime/src/media/image-stage.ts';
import { getRegisteredActionCommandReader } from '../../../../packages/core-runtime/src/actions/definition.ts';
import { assignCatalogMediaAction } from '../../src/actions/assign-catalog-media.action.ts';
import { catalogMediaLinkTarget } from '../../src/persistence/catalog-media-content.ts';
import { catalogMediaReadsForScope } from '../../src/persistence/catalog-media-reads.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const productId = '00000000-0000-4000-8000-000000000002';
const variantId = '00000000-0000-4000-8000-000000000003';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:media-reads-test:run:1',
    authMethod: 'system',
    principalId: '00000000-0000-4000-8000-000000000004',
    tenantId,
  }),
  correlationId: 'media-reads-test',
};
const productRef = {
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId,
} as const;
const variantRef = {
  moduleId: 'commerce.catalog',
  resourceId: variantId,
  resourceType: 'commerce.catalog.variant',
  tenantId,
} as const;
const productSet = {
  assignmentSetId: '00000000-0000-4000-8000-000000000010',
  currentRevision: 4,
  productId,
  tenantId,
  variantId: null,
};
const variantSet = {
  ...productSet,
  assignmentSetId: '00000000-0000-4000-8000-000000000011',
  currentRevision: 3,
  variantId,
};
const media = (assignmentId: string, assignmentSetId: string, position: number, purpose = 'technical drawing') => ({
  assignmentId,
  assignmentSetId,
  currentRevision: 1,
  ownerModuleId: 'documents.center',
  ownerResourceId: assignmentId,
  ownerResourceType: 'documents.center.resource',
  ownerTenantId: tenantId,
  position,
  purpose,
  resourceKind: 'MEDIA',
  state: 'ACTIVE',
  tenantId,
});
const first = media('00000000-0000-4000-8000-000000000020', productSet.assignmentSetId, 1);
const second = media('00000000-0000-4000-8000-000000000021', productSet.assignmentSetId, 2, 'photo');
const own = media('00000000-0000-4000-8000-000000000022', variantSet.assignmentSetId, 1, 'detail');

const serviceWith = (
  sets: (readonly (typeof productSet | typeof variantSet)[])[],
  assignments: (readonly ReturnType<typeof media>[])[],
) => {
  const queried: unknown[] = [];
  const transaction = {
    select: () => ({
      from: (
        table:
          | typeof products
          | typeof productVariants
          | typeof catalogMediaAssignmentSets
          | typeof catalogMediaAssignments,
      ) => {
        queried.push(table);
        return {
          where: () => {
            if (table === products) {
              return Effect.succeed([{ productId }]);
            }
            if (table === productVariants) {
              return Effect.succeed([{ productId }]);
            }
            if (table === catalogMediaAssignmentSets) {
              return Effect.succeed(sets.shift() ?? []);
            }
            if (table === catalogMediaAssignments) {
              return Effect.succeed(assignments.shift() ?? []);
            }
            return Effect.succeed([]);
          },
        };
      },
    }),
  };
  // @ts-expect-error Mock exposes only the exercised Drizzle chains.
  return { queried, service: catalogMediaReadsForScope(transaction, scope) };
};

describe('Catalog private media reads', () => {
  it('distinguishes Product and Variant image targets even when their UUIDs coincide', () => {
    const product = catalogMediaLinkTarget(productRef);
    const variant = catalogMediaLinkTarget({ ...variantRef, resourceId: productId });
    expect(product).toMatchObject({ resourceId: productId, resourceType: 'commerce.catalog.product' });
    expect(variant).toEqual({ ...product, resourceType: 'commerce.catalog.variant' });
  });

  it.effect('returns the first ordered medium as main with the exact Product set revision', () =>
    Effect.gen(function* mainMedia() {
      const { service } = serviceWith([[productSet]], [[second, first]]);
      const result = Option.getOrThrow(yield* service.current(productRef));
      expect(result.main?.assignmentId).toBe(first.assignmentId);
      expect(result.ordered.map((item) => item.assignmentId)).toEqual([first.assignmentId, second.assignmentId]);
      expect(result.setRevision).toBe(4);
      expect(result.source).toBe('PRODUCT');
      expect(result.illustrativeFallback).toBe(false);
    }),
  );

  it.effect('uses an active Variant set in place of Product and falls back after its last assignment is removed', () =>
    Effect.gen(function* variantFallback() {
      const ownResult = Option.getOrThrow(
        yield* serviceWith([[productSet], [variantSet]], [[first], [own]]).service.current(variantRef),
      );
      expect(ownResult.ordered.map((item) => item.assignmentId)).toEqual([own.assignmentId]);
      expect(ownResult.setRevision).toBe(3);
      expect(ownResult.source).toBe('VARIANT');
      const fallback = Option.getOrThrow(
        yield* serviceWith([[productSet], [variantSet]], [[first], [{ ...own, state: 'REMOVED' }]]).service.current(
          variantRef,
        ),
      );
      expect(fallback.main?.assignmentId).toBe(first.assignmentId);
      expect(fallback.source).toBe('PRODUCT');
      expect(fallback.illustrativeFallback).toBe(true);
      expect(fallback.setRevision).toBe(4);
    }),
  );

  it.effect('fails closed on ambiguous sets, corrupt ordering, and foreign Tenant targets before querying', () =>
    Effect.gen(function* corruptRows() {
      const ambiguous = yield* serviceWith([[productSet, productSet]], [])
        .service.current(productRef)
        .pipe(Effect.catchTag('CatalogPersistenceUnavailable', () => Effect.succeed('unavailable' as const)));
      expect(ambiguous).toBe('unavailable');
      const corrupt = yield* serviceWith([[productSet]], [[{ ...first, position: 2 }]])
        .service.current(productRef)
        .pipe(Effect.catchTag('CatalogPersistenceUnavailable', () => Effect.succeed('unavailable' as const)));
      expect(corrupt).toBe('unavailable');
      const { queried, service } = serviceWith([], []);
      const foreign = yield* service
        .current({ ...productRef, tenantId: variantId })
        .pipe(Effect.catchTag('CatalogPersistenceUnavailable', () => Effect.succeed('unavailable' as const)));
      expect(foreign).toBe('unavailable');
      expect(queried).toEqual([]);
    }),
  );
});

it.effect('proposes only an uploaded Core asset, with its exact Product or Variant owner and company scope', () =>
  Effect.gen(function* catalogProposal() {
    const image = Option.getOrThrow(
      Option.fromUndefinedOr(getRegisteredActionCommandReader(assignCatalogMediaAction)?.proposalImage),
    );
    const company = { ...scope, legalEntityId: '00000000-0000-4000-8000-000000000033' };
    const upload = {
      filename: 'proof.jpg',
      full: { contentBase64: '/9j/AQ==' },
      thumbnail: { contentBase64: '/9j/Ag==' },
    };
    const proposalId = '00000000-0000-4000-8000-000000000032';
    const resourceRef = {
      moduleId: 'core.media',
      resourceId: '00000000-0000-4000-8000-000000000031',
      resourceType: 'core.media.asset',
      tenantId,
    };
    const assignment = {
      assignmentId: first.assignmentId,
      evidenceRefs: [],
      expectedSetRevision: 0,
      order: 1,
      purpose: 'photo',
      reason: 'Proof',
      resourceKind: 'MEDIA',
      resourceRef,
      subjectRef: productRef,
    };
    expect(image.path).toEqual(['upload']);
    expect(Option.isNone(yield* image.select(assignment, proposalId))).toBe(true);
    for (const subjectRef of [productRef, { ...variantRef, resourceId: productId }]) {
      const payload = { ...assignment, subjectRef, upload };
      yield* image.preflight(payload, company);
      expect(Option.getOrThrow(yield* image.select(payload, proposalId))).toEqual({
        mediaAssetId: resourceRef.resourceId,
        target: catalogMediaLinkTarget(subjectRef),
        upload,
      });
    }
    const registration = assignCatalogMediaAction;
    const command = yield* resolveActionCommandV2({
      payload: yield* Schema.decodeUnknownEffect(registration.descriptor.payloadSchema)(assignment),
      registration,
      scope: company,
    });
    const target = { ...catalogMediaLinkTarget(productRef) };
    const reference = {
      binding: {
        actionKey: command.actionKey,
        full: { byteSize: 4, mimeType: 'image/jpeg', sha256: 'a'.repeat(64) },
        legalEntityId: company.legalEntityId,
        mediaAssetId: resourceRef.resourceId,
        originalRequestHash: 'b'.repeat(64),
        ownerTargetHash: imageStageOwner(target),
        proposalInvocationId: proposalId,
        provider: 'r2-image:0123456789abcdef',
        requesterPrincipalId: company.principalId,
        tenantId,
      },
      filename: 'proof.jpg',
      format: 'core.image-proposal/1',
      target,
    };
    const read = (outer: Schema.Json) =>
      readProposalImageReference({
        command: { ...command, payload: outer },
        registration,
        scope: company,
      });
    expect((yield* read({ ...assignment, upload: reference })).binding.mediaAssetId).toBe(resourceRef.resourceId);
    expect(yield* Effect.isFailure(image.select({ ...assignment, upload: reference }, proposalId))).toBe(true);
    for (const invalid of [
      { ...assignment, resourceKind: 'DOCUMENT' },
      { ...assignment, resourceRef: { ...resourceRef, resourceId: proposalId } },
      { ...assignment, subjectRef: { ...variantRef, resourceId: productId } },
      {
        ...assignment,
        resourceRef: { ...resourceRef, tenantId: variantId },
        subjectRef: { ...productRef, tenantId: variantId },
      },
      { ...assignment, subjectRef: { ...productRef, tenantId: variantId } },
      { ...assignment, purpose: '' },
      { ...assignment, unexpected: true },
    ]) {
      expect(yield* Effect.isFailure(read({ ...invalid, upload: reference }))).toBe(true);
    }
    const payload = { ...assignment, upload };
    expect(yield* Effect.isFailure(image.preflight(payload, scope))).toBe(true);
    expect(yield* Effect.isFailure(image.preflight(payload, { ...company, tenantId: variantId }))).toBe(true);
    expect(yield* Effect.isFailure(image.preflight({ ...payload, resourceKind: 'DOCUMENT' }, company))).toBe(true);
  }),
);
