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
  WithdrawPublicationResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
} from '../../../../verticals/content/shared/action-contracts.ts';
import { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  ComposedFixtureFailure,
  content,
  diagnostics,
  during,
  expectProblem,
  makeWorld,
  seedStorefront,
  send,
  storefrontCorrelationId,
  unavailableOwner,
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
const FIRST_APP = 'shop-cz';
const SECOND_APP = 'shop-eu';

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

const tenantScope = { kind: 'TENANT' } as const satisfies Schema.JsonObject;

/** One Czech text for the Tenant context, published and selected for its use. */
const publishFor = Effect.fn(function* publishFor(
  act: Writer,
  use: { readonly subject?: ReturnType<typeof productRef>; readonly useKey: string },
  document: Schema.JsonObject,
  scope: Schema.JsonObject = tenantScope,
) {
  const internalName = `Text ${yield* uuid}`;
  // A text about one Product is marketing copy, which states its Product when it is created and never changes it.
  const created =
    use.subject === undefined
      ? { internalName, kind: 'PAGE' }
      : { internalName, kind: 'MARKETING_COPY', subject: use.subject };
  const { contentId } = yield* act('create-content', created, CreateContentResultSchema);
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
          makeCompositionSnapshot,
          makeExternalIdentityProviderDeployment,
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

const text = (title: string) => ({ blocks: [paragraph('p', title)], title });

/**
 * Scoped Content (#2231): two applications of one Tenant read their own texts of one use, the Channel's and the
 * Tenant's, and no scope ever answers with another's text. Content, Registry, Shell, Catalog and Assortment are real.
 */
const readsScopedContent = withAccessAdminCase((accessCase) =>
  Effect.scoped(
    Effect.gen(function* scopedContent() {
      const [companyA = ''] = accessCase.companies;
      const world = yield* makeWorld(
        accessCase,
        {
          makeAuthDatabase,
          makeAuthenticationServiceDouble,
          makeCompositionSnapshot,
          makeExternalIdentityProviderDeployment,
          makeGatewayIssuerLayer,
          makeInstalledModuleCatalogLoader,
          makeShellAuthenticationApiRuntime,
        },
        {
          additionalStorefronts: [{ sellingLegalEntityIds: [companyA], storefrontAppId: SECOND_APP }],
          content: true,
          routeDeadlineMillis: 60_000,
        },
      );
      const second = world.additionalStorefronts.at(0);
      if (second === undefined) {
        return yield* new ComposedFixtureFailure({ reason: 'The world has no second storefront' });
      }
      const secondApplicationId = yield* seedStorefront(world.accessCase, {
        allowedChannels: '["B2C"]',
        appId: SECOND_APP,
        client: second,
        tenantId: world.tenantA,
      });
      const staffPrincipalId = accessCase.ids.get('member')?.principalId ?? '';
      const { secret } = yield* world.bindKey(staffPrincipalId, world.tenantA);
      yield* accessCase.assignRole({
        capabilityKeys: [
          ...writerCapabilities,
          'commerce.content.publication.withdraw',
          'commerce.storefront-registry.storefront-application.read-current',
        ],
        persona: 'member',
      });
      const act = staffWriter(world, secret);
      const tenant = tenantScope;
      const channel = { channel: 'B2C', kind: 'CHANNEL' } as const;
      const first = { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: FIRST_APP } as const;
      const other = { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: SECOND_APP } as const;
      yield* publishFor(act, { useKey: 'about-us' }, text('Text Tenant'), tenant);
      yield* publishFor(act, { useKey: 'about-us' }, text('Text Channel'), channel);
      const publishedFirst = yield* publishFor(act, { useKey: 'about-us' }, text('Text S1'), first);
      const publishedOther = yield* publishFor(act, { useKey: 'about-us' }, text('Text S2'), other);
      yield* publishFor(act, { useKey: 'only-tenant' }, text('Jen Tenant'), tenant);
      yield* publishFor(act, { useKey: 'only-first' }, text('Jen S1'), first);

      const firstToken = yield* world.accessToken(world.storefront);
      const secondToken = yield* world.accessToken(second);
      const read = (bearer: string, query: string, useKey = 'about-us') =>
        world.storefrontCall({ bearer, path: `contents/${useKey}?language=${language}${query}` });
      const titleOf = Effect.fn(function* titleOf(answer: Answer) {
        return (yield* answered(world, answer, ContentSchema)).title;
      });

      // E3: a legacy request, with no scope or the explicit Tenant, is the Tenant's text for both applications.
      for (const bearer of [firstToken, secondToken]) {
        expect(yield* titleOf(yield* read(bearer, ''))).toBe('Text Tenant');
        expect(yield* titleOf(yield* read(bearer, '&contentScope=TENANT'))).toBe('Text Tenant');
        expect(yield* titleOf(yield* read(bearer, '&contentScope=CHANNEL'))).toBe('Text Channel');
      }
      // Acceptance: S1 and S2 of one Tenant read different real texts of the same use and language.
      expect(yield* titleOf(yield* read(firstToken, '&contentScope=STOREFRONT'))).toBe('Text S1');
      expect(yield* titleOf(yield* read(secondToken, '&contentScope=STOREFRONT'))).toBe('Text S2');

      // E5: a scope selected for no text is never answered with another scope's text.
      expect(yield* titleOf(yield* read(firstToken, '', 'only-tenant'))).toBe('Jen Tenant');
      for (const [bearer, scope, useKey] of [
        [firstToken, 'CHANNEL', 'only-tenant'],
        [firstToken, 'STOREFRONT', 'only-tenant'],
        [secondToken, 'STOREFRONT', 'only-first'],
        [secondToken, 'CHANNEL', 'only-first'],
      ] as const) {
        const answer = yield* read(bearer, `&contentScope=${scope}`, useKey);
        yield* expectProblem(world, answer, 404, 'CONTENT_NOT_FOUND');
        expect(answer.text).not.toContain('Jen');
      }
      // E5, foreign Tenant (review M3): the Tenant comes from the credential, so the credential of another Tenant reads
      // the Content of that Tenant, which holds no text of this use: never this Tenant's text, at any scope.
      const foreignToken = yield* world.accessToken(world.foreignShop);
      for (const scope of ['TENANT', 'CHANNEL', 'STOREFRONT'] as const) {
        const answer = yield* read(foreignToken, `&contentScope=${scope}`);
        yield* expectProblem(world, answer, 404, 'CONTENT_NOT_FOUND');
        expect(answer.text).not.toContain('Text');
        expect(answer.text).not.toContain(publishedFirst.contentId);
        const listed = yield* world.storefrontCall({
          bearer: foreignToken,
          path: `contents?limit=50&contentScope=${scope}`,
        });
        expect(listed.text).not.toContain(publishedFirst.contentId);
        expect(listed.text).not.toContain('about-us');
        expect(listed.text).not.toContain('only-first');
      }
      // A credential of another Tenant cannot name this Tenant's application, and cannot continue its list or feed.
      yield* expectProblem(
        world,
        yield* read(foreignToken, `&contentScope=STOREFRONT&storefrontAppId=${FIRST_APP}`),
        400,
        'REQUEST_INVALID',
      );
      for (const scope of ['TENANT', 'CHANNEL', 'STOREFRONT'] as const) {
        const ownPage = yield* answered(
          world,
          yield* world.storefrontCall({ bearer: firstToken, path: `contents?limit=1&contentScope=${scope}` }),
          PageSchema,
        );
        yield* expectProblem(
          world,
          yield* world.storefrontCall({
            bearer: foreignToken,
            path: `contents?limit=1&cursor=${encodeURIComponent(ownPage.nextCursor ?? '')}&contentScope=${scope}`,
          }),
          400,
          'REQUEST_INVALID',
        );
        if (scope !== 'TENANT') {
          yield* expectProblem(
            world,
            yield* world.storefrontCall({
              bearer: foreignToken,
              path: `content-changes?after=${ownPage.changePosition}&contentScope=${scope}`,
            }),
            400,
            'REQUEST_INVALID',
          );
        }
      }
      // E4: the application is the credential's: naming the other one, or another Channel, is no selector.
      for (const query of [
        `&contentScope=STOREFRONT&storefrontAppId=${SECOND_APP}`,
        '&contentScope=STOREFRONT&channel=B2B',
        '&contentScope=GLOBAL',
      ]) {
        const answer = yield* read(firstToken, query);
        yield* expectProblem(world, answer, 400, 'REQUEST_INVALID');
        expect(answer.text).not.toContain('Text S2');
      }
      yield* expectProblem(
        world,
        yield* world.storefrontCall({
          bearer: firstToken,
          channel: 'B2B',
          path: `contents/about-us?language=${language}&contentScope=STOREFRONT`,
        }),
        403,
        'STOREFRONT_CHANNEL_FORBIDDEN',
      );

      // E8: the list, its cursor and the change feed are the scope's and the application's own.
      const listFirst = yield* answered(
        world,
        yield* world.storefrontCall({ bearer: firstToken, path: 'contents?limit=1&contentScope=STOREFRONT' }),
        PageSchema,
      );
      expect(listFirst.nextCursor).toBeDefined();
      const listOther = yield* answered(
        world,
        yield* world.storefrontCall({ bearer: secondToken, path: 'contents?limit=50&contentScope=STOREFRONT' }),
        PageSchema,
      );
      expect(listOther.entries.map(({ useKey }) => useKey)).toStrictEqual(['about-us']);
      expect(
        listOther.entries.flatMap((entry) => (entry.outcome === 'PUBLISHED' ? [entry.revisionId] : [])),
      ).toStrictEqual([publishedOther.revisionId]);
      const cursor = encodeURIComponent(listFirst.nextCursor ?? '');
      for (const [bearer, scope] of [
        [firstToken, 'CHANNEL'],
        [firstToken, 'TENANT'],
        [secondToken, 'STOREFRONT'],
      ] as const) {
        yield* expectProblem(
          world,
          yield* world.storefrontCall({ bearer, path: `contents?limit=1&cursor=${cursor}&contentScope=${scope}` }),
          400,
          'REQUEST_INVALID',
        );
      }
      yield* expectProblem(
        world,
        yield* world.storefrontCall({ bearer: firstToken, path: `contents?limit=1&cursor=${cursor}` }),
        400,
        'REQUEST_INVALID',
      );
      const resumed = yield* answered(
        world,
        yield* world.storefrontCall({
          bearer: firstToken,
          path: `contents?limit=1&cursor=${cursor}&contentScope=STOREFRONT`,
        }),
        PageSchema,
      );
      expect(resumed.entries.map(({ useKey }) => useKey)).not.toContain(listFirst.entries.at(0)?.useKey);

      const feedFirst = yield* answered(
        world,
        yield* world.storefrontCall({ bearer: firstToken, path: 'content-changes?after=0&contentScope=STOREFRONT' }),
        ChangesSchema,
      );
      expect(feedFirst.changes.length).toBeGreaterThan(0);
      expect(
        feedFirst.changes.some(
          (change) => change.kind !== 'EXTERNAL_DOMAIN_CHANGED' && change.variantId === publishedOther.variantId,
        ),
      ).toBe(false);
      expect(
        feedFirst.changes.some(
          (change) => change.kind !== 'EXTERNAL_DOMAIN_CHANGED' && change.variantId === publishedFirst.variantId,
        ),
      ).toBe(true);
      for (const [bearer, scope] of [
        [secondToken, 'STOREFRONT'],
        [firstToken, 'CHANNEL'],
      ] as const) {
        yield* expectProblem(
          world,
          yield* world.storefrontCall({
            bearer,
            path: `content-changes?after=${feedFirst.nextPosition}&contentScope=${scope}`,
          }),
          400,
          'REQUEST_INVALID',
        );
      }
      // A position a feed does not hold is a restart, never an empty complete feed.
      yield* expectProblem(
        world,
        yield* world.storefrontCall({ bearer: firstToken, path: `content-changes?after=${feedFirst.nextPosition}` }),
        409,
        'CONTENT_CHANGES_RESTART_REQUIRED',
      );

      // E9: a text withdrawn is not found for its own scope and is not replaced by another scope's.
      yield* act(
        'withdraw-publication',
        { contentId: publishedOther.contentId, expectedPublicationVersion: 1, variantId: publishedOther.variantId },
        WithdrawPublicationResultSchema,
      );
      const withdrawn = yield* read(secondToken, '&contentScope=STOREFRONT');
      yield* expectProblem(world, withdrawn, 404, 'CONTENT_NOT_FOUND');
      expect(withdrawn.text).not.toContain('Text');
      expect(yield* titleOf(yield* read(firstToken, '&contentScope=STOREFRONT'))).toBe('Text S1');

      // An owner that cannot answer is unavailable for every scope, and no Tenant text stands in.
      for (const query of ['', '&contentScope=CHANNEL', '&contentScope=STOREFRONT']) {
        const down = yield* during(world, unavailableOwner(content), read(firstToken, query));
        yield* expectProblem(world, down, 503, 'CONTENT_UNAVAILABLE');
        expect(down.text).not.toContain('Text');
      }

      // A suspended application and a revoked credential are refused as their own, with no other scope's text.
      yield* world.sql(
        `insert into storefront_registry.storefront_application_revisions
           (tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle, effective_from, reason,
            action_invocation_id, acting_principal_id)
         values ('${world.tenantA}', '${secondApplicationId}', 2, '["B2C"]'::jsonb, 'SUSPENDED',
                 now() - interval '1 hour', 'D24 fixture', '${yield* uuid}', '${yield* uuid}')`,
      );
      yield* world.sql(
        `update storefront_registry.storefront_applications set current_revision = 2
         where storefront_application_id = '${secondApplicationId}'`,
      );
      for (const query of ['', '&contentScope=CHANNEL', '&contentScope=STOREFRONT']) {
        const suspended = yield* read(secondToken, query);
        yield* expectProblem(world, suspended, 403, 'STOREFRONT_NOT_CURRENT');
        expect(suspended.text).not.toContain('Text');
      }
      expect(yield* titleOf(yield* read(firstToken, '&contentScope=STOREFRONT'))).toBe('Text S1');
      yield* world.sql(`update auth.apikey set enabled = false where id = '${world.storefront.providerKeyId}'`);
      yield* expectProblem(
        world,
        yield* read(firstToken, '&contentScope=STOREFRONT'),
        401,
        'STOREFRONT_AUTHENTICATION_FAILED',
      );
      return yield* Effect.void;
    }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
  ),
);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '300 seconds' })(
  'Content on the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'reads published Content and withholds what names a Product the storefront does not show',
      () => readsPublishedContent,
      1_200_000,
    );
    suite.effect(
      'reads Content of the Tenant, the Channel and each Storefront as their own, and falls back to none',
      () => readsScopedContent,
      1_200_000,
    );
  },
);
