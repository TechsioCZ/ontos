import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  StorefrontContentChangesPageSchema,
  StorefrontContentPageSchema,
  StorefrontContentSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/product-content.ts';
import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import {
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
} from '../../../../verticals/content/shared/action-contracts.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  content,
  diagnostics,
  expectProblem,
  makeWorld,
  send,
  storefrontCorrelationId,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { Answer, World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Published Content through the Storefront API (#1422, D23 CONTENT_HANDOFF): the real Shell, the edge, Content,
 * Storefront Registry, Assortment and Catalog. Staff write and publish the texts with Content's own Actions; the
 * storefront reads them anonymously, for the Tenant context, and never learns of a Product it does not show.
 */

const { apiPrefix } = shellAuthenticationApiContract;
const language = 'cs';

const TokenSchema = Schema.fromJsonString(GatewayContextResponseSchema);
const ContentSchema = Schema.fromJsonString(StorefrontContentSchema);
const PageSchema = Schema.fromJsonString(StorefrontContentPageSchema);
const ChangesSchema = Schema.fromJsonString(StorefrontContentChangesPageSchema);

/** Every Content capability the staff writer uses. */
const writerCapabilities = [
  'commerce.content.content.create',
  'commerce.content.publication.publish',
  'commerce.content.revision.save',
  'commerce.content.selection.change',
  'commerce.content.variant.create',
];

const answered = Effect.fn(function* answered<Value, Encoded>(
  world: World,
  answer: Answer,
  schema: Schema.Codec<Value, Encoded>,
) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  return Schema.decodeUnknownSync(schema)(answer.text);
});

/** A Catalog Product as Content states it: the stored reference, never verified by Content. */
const productRef = (world: World, productId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: productId,
  resourceType: 'commerce.catalog.product',
  tenantId: world.tenantA,
});

const paragraph = (blockId: string, text: string) => ({ blockId, spans: [{ text, type: 'text' }], type: 'paragraph' });

/**
 * Content's Actions as a staff member of the Tenant: each Action under its own Tenant-scoped gateway context, since an
 * assertion is redeemed once.
 */
const staffWriter = (world: World, secret: string) =>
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

type Writer = ReturnType<typeof staffWriter>;

/** One Czech text for the Tenant context, published and selected for its use. */
const publishFor = Effect.fn(function* publishFor(
  act: Writer,
  use: { readonly subject?: ReturnType<typeof productRef>; readonly useKey: string },
  document: Schema.JsonObject,
) {
  const internalName = `Text ${yield* uuid}`;
  // A text about one Product is marketing copy, which states its Product when it is created and never changes it.
  const created =
    use.subject === undefined
      ? { internalName, kind: 'PAGE' }
      : { internalName, kind: 'MARKETING_COPY', subject: use.subject };
  const { contentId } = yield* act('create-content', created, CreateContentResultSchema);
  const scope = { kind: 'TENANT' };
  const { variantId } = yield* act('create-variant', { contentId, language, scope }, CreateVariantResultSchema);
  const { revisionId } = yield* act('save-revision', { contentId, document, variantId }, SaveRevisionResultSchema);
  yield* act(
    'publish-revision',
    { contentId, expectedPublicationVersion: 0, revisionId, variantId },
    PublishRevisionResultSchema,
  );
  yield* act(
    'change-selection',
    { choice: 'VARIANT', expectedVersion: 0, language, target: scope, use, variantId },
    ChangeSelectionResultSchema,
  );
  return { contentId, revisionId, variantId };
});

const readsPublishedContent = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* publishedContent() {
      const world = yield* makeWorld(
        accessCase,
        {
          makeAuthDatabase,
          makeAuthenticationServiceDouble,
          makeCommerceExternalIdentityDeployment,
          makeCompositionSnapshot,
          makeGatewayIssuerLayer,
          makeInstalledModuleCatalogLoader,
          makeShellAuthenticationApiRuntime,
        },
        { content: true, routeDeadlineMillis: 60_000 },
      );
      const [shown, hidden] = yield* seedCatalogProducts(accessCase, { count: 2, tenantId: world.tenantA });
      if (shown === undefined || hidden === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce two Products' });
      }
      const bind = yield* assortmentPolicyOf(accessCase, {
        legalEntityId: world.companyA,
        marketId: world.marketId,
        storefrontApplicationId: world.applicationId,
        tenantId: world.tenantA,
      });
      yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
      yield* bind({ effect: 'DENY', selector: { productId: hidden.productId } }).pipe(Effect.orDie);

      const staffPrincipalId = accessCase.ids.get('member')?.principalId ?? '';
      const { secret } = yield* world.bindKey(staffPrincipalId, world.tenantA);
      // Content's Actions take no company, so the writer's role is held in the Tenant context.
      yield* accessCase.assignRole({ capabilityKeys: writerCapabilities, persona: 'member' });
      const act = staffWriter(world, secret);
      const shownRef = productRef(world, shown.productId);
      const hiddenRef = productRef(world, hidden.productId);
      const about = yield* publishFor(
        act,
        { useKey: 'about-us' },
        {
          blocks: [
            paragraph('intro', 'Kdo jsme'),
            { ...paragraph('shown', 'Police A unese 60 kg.'), subjects: [shownRef] },
            { ...paragraph('hidden', 'Skrytá police B.'), subjects: [hiddenRef] },
          ],
          title: 'O nás',
        },
      );
      yield* publishFor(act, { useKey: 'secret-shelf' }, { blocks: [], title: 'Skrytá', titleSubjects: [hiddenRef] });
      yield* publishFor(act, { subject: shownRef, useKey: 'care' }, { blocks: [], title: 'Péče o polici A' });
      yield* publishFor(act, { subject: hiddenRef, useKey: 'care' }, { blocks: [], title: 'Péče o polici B' });

      const bearer = yield* world.accessToken(world.storefront);
      const get = (path: string) => world.storefrontCall({ bearer, path });

      // A text reads for the Tenant context, with every unit about a Product the storefront does not show left out.
      const read = yield* answered(world, yield* get(`contents/about-us?language=${language}`), ContentSchema);
      expect(read).toMatchObject({ contentId: about.contentId, language, title: 'O nás', useKey: 'about-us' });
      expect(read.blocks.map(({ blockId }) => blockId)).toStrictEqual(['intro', 'shown']);
      const withheld = yield* get(`contents/about-us?language=${language}`);
      expect(withheld.text).not.toContain(hidden.productId);
      expect(withheld.text).not.toContain('Skrytá police B');

      // A text whose title names a Product the storefront does not show is not answered at all.
      const secretShelf = yield* get(`contents/secret-shelf?language=${language}`);
      expect(secretShelf.status, secretShelf.text).toBe(404);
      expect(secretShelf.text).not.toContain(hidden.productId);

      // A Product's text reads only for a Product the storefront shows.
      const care = yield* answered(
        world,
        yield* get(`products/${shown.productId}/contents/care?language=${language}`),
        ContentSchema,
      );
      expect(care.title).toBe('Péče o polici A');
      yield* expectProblem(
        world,
        yield* get(`products/${hidden.productId}/contents/care?language=${language}`),
        404,
        'PRODUCT_NOT_FOUND_OR_VISIBLE',
      );

      // The list names the uses the Tenant determined, never one about a hidden Product.
      const page = yield* answered(world, yield* get('contents?limit=50'), PageSchema);
      const listed = page.entries.map((entry) => entry.useKey).toSorted();
      expect(listed).toContain('about-us');
      expect(listed).toContain('care');
      const listText = (yield* get('contents?limit=50')).text;
      expect(listText).not.toContain(hidden.productId);

      // The change feed states what changed after a position, as ids and keys.
      const feed = yield* answered(world, yield* get('content-changes?after=0'), ChangesSchema);
      expect(feed.changes.length).toBeGreaterThan(0);
      expect(feed.changes.some((change) => 'contentId' in change && change.contentId === about.contentId)).toBe(true);

      // Content reads take a language and answer only the anonymous storefront.
      yield* expectProblem(world, yield* get('contents/about-us'), 400, 'REQUEST_INVALID');
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'Content on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'reads published Content and withholds what names a Product the storefront does not show',
      () => readsPublishedContent,
      1_200_000,
    );
  },
);
