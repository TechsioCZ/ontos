import { Effect, Schema } from 'effect';
import { expect } from 'effect-rstest';

import { StorefrontContentSchema } from '../../../../packages/commerce-storefront-api-contracts/src/product-content.ts';
import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import {
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
} from '../../../../verticals/content/shared/action-contracts.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { content, diagnostics, send, storefrontCorrelationId, uuid } from './commerce-storefront-world.ts';
import type { Answer, World } from './commerce-storefront-world.ts';

/* Content as a staff member writes it in the composed world, for the storefront proofs that read it. */

const { apiPrefix } = shellAuthenticationApiContract;
export const language = 'cs';

const TokenSchema = Schema.fromJsonString(GatewayContextResponseSchema);
export const ContentSchema = Schema.fromJsonString(StorefrontContentSchema);
/** Every Content capability the staff writer uses. */
export const writerCapabilities = [
  'commerce.content.content.create',
  'commerce.content.publication.publish',
  'commerce.content.revision.save',
  'commerce.content.selection.change',
  'commerce.content.variant.create',
];

export const answered = Effect.fn(function* answered<Value, Encoded>(
  world: World,
  answer: Answer,
  schema: Schema.Codec<Value, Encoded>,
) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  return yield* Schema.decodeUnknownEffect(schema)(answer.text);
});

/** A Catalog Product as Content states it: the stored reference, never verified by Content. */
export const productRef = (world: World, productId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId: world.tenantA,
});

/** A recorded Variant of a Product as Content states it: its own subject, never the Product's. */
export const variantRef = (world: World, variantId: string) => ({
  ...productRef(world, variantId),
  resourceType: 'commerce.catalog.variant',
});

export const paragraph = (blockId: string, text: string) => ({
  blockId,
  spans: [{ text, type: 'text' }],
  type: 'paragraph',
});

/**
 * Content's Actions as a staff member of the Tenant: each Action under its own Tenant-scoped gateway context, since an
 * assertion is redeemed once.
 */
export const staffWriter = (world: World, secret: string) =>
  Effect.fn(function* act<Value, Encoded>(
    action: string,
    body: Schema.JsonObject,
    result: Schema.Codec<Value, Encoded>,
  ) {
    const context = yield* send(`${world.shellOrigin}${apiPrefix}/auth/api-key/gateway-context`, {
      body: JSON.stringify({ audience: content, compositionRevision: world.compositionRevision }),
      headers: { 'content-type': 'application/json', 'x-api-key': secret },
      method: 'POST',
    });
    const { apiBaseUrl, token } = yield* answered(world, context, TokenSchema);
    const answer = yield* send(`${world.shellOrigin}${apiBaseUrl}/content/actions/${action}`, {
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': yield* uuid,
        'x-correlation-id': storefrontCorrelationId,
        'x-ontos-composition-revision': world.compositionRevision,
      },
      method: 'POST',
    });
    return yield* answered(world, answer, Schema.fromJsonString(Schema.toEncoded(result)));
  });

export type Writer = ReturnType<typeof staffWriter>;

export const tenantScope = { kind: 'TENANT' } as const satisfies Schema.JsonObject;

/** One new Czech Content of the Tenant context, saved and published. */
export const publishVariant = Effect.fn(function* publishVariant(
  act: Writer,
  kind: { readonly kind: string; readonly subject?: ReturnType<typeof productRef> },
  document: Schema.JsonObject,
  scope: Schema.JsonObject = tenantScope,
) {
  const internalName = `Text ${yield* uuid}`;
  const { contentId } = yield* act('create-content', { internalName, ...kind }, CreateContentResultSchema);
  const { variantId } = yield* act('create-variant', { contentId, language, scope }, CreateVariantResultSchema);
  const { revisionId } = yield* act('save-revision', { contentId, document, variantId }, SaveRevisionResultSchema);
  yield* act(
    'publish-revision',
    { contentId, expectedPublicationVersion: 0, revisionId, variantId },
    PublishRevisionResultSchema,
  );
  return { contentId, revisionId, variantId };
});

/** One Czech text for the Tenant context, published and selected for its use. */
export const publishFor = Effect.fn(function* publishFor(
  act: Writer,
  use: { readonly subject?: ReturnType<typeof productRef>; readonly useKey: string },
  document: Schema.JsonObject,
  scope: Schema.JsonObject = tenantScope,
) {
  // A text about one Product is marketing copy, which states its Product when it is created and never changes it.
  const kind = use.subject === undefined ? { kind: 'PAGE' } : { kind: 'MARKETING_COPY', subject: use.subject };
  const published = yield* publishVariant(act, kind, document, scope);
  yield* act(
    'change-selection',
    { choice: 'VARIANT', expectedVersion: 0, language, target: scope, use, variantId: published.variantId },
    ChangeSelectionResultSchema,
  );
  return published;
});
