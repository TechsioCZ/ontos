import { ConfigProvider, Effect, Layer, Match, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import {
  makePublicationSourceNative,
  publicationSourceServices,
} from '../../verticals/catalog/tests/support/publication-source-native.ts';
import { catalogMediaPersistenceForScope } from '../../verticals/catalog/src/persistence/catalog-media-persistence.ts';
import { produceCatalogSelection } from '../../verticals/catalog/tests/support/retired-sibling-receiver.fixture.ts';
import { SellingScopeSchema } from '../../verticals/channel-publication/src/domain/context.ts';
import {
  LanguageTagSchema,
  PublicationTenantIdSchema,
} from '../../verticals/channel-publication/src/domain/identifiers.ts';
import { CatalogCategoriesPort } from '../../verticals/channel-publication/src/feeds/categories.ts';
import { CatalogCategoryConfirmationPort } from '../../verticals/channel-publication/src/operations/category-confirmation.ts';
import { catalogChangesSinceWith } from '../../verticals/channel-publication/src/owners/catalog/changes.ts';
import {
  catalogPublicMediaWith,
  CORE_MEDIA_PUBLIC_BASE_URL_VARIABLE,
} from '../../verticals/channel-publication/src/owners/catalog/media.ts';
import { catalogOwnerPortsWith } from '../../verticals/channel-publication/src/owners/catalog/ports.ts';
import type { CatalogSourceAsk } from '../../verticals/channel-publication/src/owners/catalog/source.ts';
import { CatalogOffersPort } from '../../verticals/channel-publication/src/ports/catalog-offers.ts';
import type { ChangeRead } from '../../verticals/channel-publication/src/ports/change-signals.ts';
import { PublicMediaPort } from '../../verticals/channel-publication/src/ports/public-media.ts';
import { expectTagged } from '../../verticals/channel-publication/tests/support/tagged.ts';
import { feedContext } from '../../verticals/channel-publication/tests/unit/domain/fixtures.ts';

/*
 * Channel Publication's Catalog translation over the real Catalog publication Read and real Catalog records (#1722,
 * #1729, #1730, #1732). The Read runs in the Core Read runtime on a migrated database; the delegated HTTP call between
 * the two deployments is the composition's and is proven by the owner admission test. Which assigned
 * images are public is Core Media's own record, which the Catalog Read asks in-process.
 */

const english = LanguageTagSchema.make('en');

it.live('reads what is sellable, what it is and what changed from the real Catalog', () =>
  Effect.gen(function* catalogSourceAcceptance() {
    const native = yield* makePublicationSourceNative();
    const { principalId } = native.fixture.manager;
    const produced = yield* native.owner((transaction, scope) =>
      produceCatalogSelection(
        transaction,
        scope,
        principalId,
        new Date(native.observedAt.epochMilliseconds),
        undefined,
        false,
      ),
    );
    const variantId = produced.selected.variantRef.resourceId;
    const productId = produced.selected.productRef.resourceId;
    const random = yield* Effect.context<SecureRandom.SecureRandom>();
    const ask: CatalogSourceAsk = (request) =>
      native.read(request).pipe(
        Effect.provideContext(random),
        Effect.mapError(({ _tag }) => ({ failure: _tag, reason: 'OWNER_UNAVAILABLE' as const })),
      );
    const context = feedContext({ language: 'en' });
    const scope = yield* Schema.decodeUnknownEffect(SellingScopeSchema)({
      application: context.application,
      channel: context.channel,
      commercial: context.commercial,
    });
    const changesSince = catalogChangesSinceWith(ask);
    const read: ChangeRead = {
      application: context.application,
      channel: context.channel,
      owner: 'CATALOG',
      scope: 'TENANT',
      tenantId: PublicationTenantIdSchema.make(native.fixture.tenantId),
    };

    yield* Effect.gen(function* overPorts() {
      const offers = yield* CatalogOffersPort;
      const categories = yield* CatalogCategoriesPort;
      const confirmation = yield* CatalogCategoryConfirmationPort;
      const list = offers.sellableSelections(scope, english).pipe(
        Effect.flatMap((outcome) =>
          Match.value(outcome).pipe(
            Match.tag('FinalPage', (page) => Effect.succeed(page)),
            Match.orElse(() => Effect.die('Expected the final page')),
          ),
        ),
      );

      const listed = yield* list;
      expectTagged(listed.completeness, 'SetComplete');
      // Two Variants and one selectable Package Option.
      expect(listed.items).toHaveLength(3);
      const own = listed.items.filter((item) => item.productId === productId && item.variantId === variantId);
      expect(own).toHaveLength(2);
      expect(own.filter((item) => item.packageOptionRevisionId !== undefined)).toHaveLength(1);

      const described = yield* Effect.all(listed.items.map((item) => offers.describeSelection(item, english)));
      for (const outcome of described) {
        expectTagged(outcome, 'Usable');
        expect(outcome).toMatchObject({ value: { language: 'en', name: 'Observed sample' } });
      }
      const retired = yield* Effect.fromNullishOr(own[0]);

      // Public images (#1730): an assigned asset is public only while Core Media holds a current grant for it.
      const { tenantId } = native.fixture;
      const crypto = yield* SecureRandom.SecureRandom;
      const assignImage = Effect.fn('CatalogSourceAcceptance.assignImage')(function* assignImage(
        subjectRef: typeof produced.selected.variantRef | typeof produced.selected.productRef,
        order: number,
      ) {
        const mediaAssetId = yield* crypto.uuidV4();
        yield* native.admin.unsafe(
          `insert into core.media_assets (media_asset_id, tenant_id, ingestion_source, storage_provider, storage_key, display_filename, mime_type, byte_size, content_sha256, sealed_at, processing_status)
           values ($1, $2, 'integration', 'in-memory-test-double', $3, 'photo', 'image/png', 1, $4, now(), 'ready')`,
          [mediaAssetId, tenantId, `core-media/v1/${tenantId}/${mediaAssetId}`, 'a'.repeat(64)],
        );
        const actionInvocationId = yield* crypto.uuidV4();
        yield* native.owner((transaction, ownerScope) =>
          catalogMediaPersistenceForScope(transaction, ownerScope).assign({
            actionInvocationId,
            assignmentId: mediaAssetId,
            evidenceRefs: ['fixture:1710:publication-source'],
            expectedSetRevision: order - 1,
            order,
            principalId,
            purpose: 'gallery',
            reason: 'Publication source evidence',
            resourceKind: 'MEDIA',
            resourceRef: {
              moduleId: 'core.media',
              resourceId: mediaAssetId,
              resourceType: 'core.media.asset',
              tenantId,
            },
            subjectRef,
          }),
        );
        const publicId = yield* crypto.uuidV4();
        const grant = native.admin.unsafe(
          'insert into core.media_public_grants (public_id, tenant_id, media_asset_id) values ($1, $2, $3)',
          [publicId, tenantId, mediaAssetId],
        );
        const revoke = native.admin.unsafe(
          'update core.media_public_grants set revoked_at = now() where public_id = $1',
          [publicId],
        );
        return { grant, revoke, url: `https://obchod.cz/shell-super-app-api/core/media/public/${publicId}` };
      });
      const picture = Effect.gen(function* picture() {
        const port = yield* PublicMediaPort;
        return yield* port.publicImage({ scope, selection: retired });
      });

      const ofProduct = yield* assignImage(produced.selected.productRef, 1);
      expectTagged(yield* picture, 'Absent', { reason: 'NOT_PUBLIC' });
      yield* ofProduct.grant;
      expect(yield* picture).toMatchObject({ value: { fact: { url: ofProduct.url } } });

      // The Variant's own set of two replaces the Product's, in the assigned order.
      const first = yield* assignImage(produced.selected.variantRef, 1);
      const second = yield* assignImage(produced.selected.variantRef, 2);
      expectTagged(yield* picture, 'Absent', { reason: 'NOT_PUBLIC' });
      yield* second.grant;
      yield* first.grant;
      expect(yield* picture).toHaveProperty('value.fact', { additionalUrls: [second.url], url: first.url });
      yield* first.revoke;
      expect(yield* picture).toHaveProperty('value.fact', { url: second.url });
      yield* second.revoke;
      expectTagged(yield* picture, 'Absent', { reason: 'NOT_PUBLIC' });
      expectTagged(yield* offers.describeSelection(retired, LanguageTagSchema.make('cs')), 'Absent', {
        reason: 'NOT_FOUND',
      });

      const classified = yield* categories.categoriesOf({ scope, selection: retired });
      const categoryId = yield* Match.value(classified).pipe(
        Match.tag('Usable', ({ value }) => Effect.fromNullishOr(value.fact.assignments[0]?.categoryId)),
        Match.orElse(() => Effect.die('Expected a classification')),
      );
      expectTagged(yield* confirmation.confirmCategory(categoryId), 'Usable');

      const baseline = yield* changesSince(read);
      const position = yield* Match.value(baseline).pipe(
        Match.tag('Usable', ({ value }) => Effect.fromNullishOr(value.resume)),
        Match.orElse(() => Effect.die('Expected a change position')),
      );
      expect(yield* changesSince(read, position)).toHaveProperty('value.signals', []);

      // A revoked public use is Core Media's change, and the Catalog's feed reports it (#1730 H1).
      yield* ofProduct.revoke;
      const revoked = yield* changesSince(read, position);
      expect(revoked).toHaveProperty('value.signals.0.owner', 'CATALOG');
      const afterRevocation = yield* Match.value(revoked).pipe(
        Match.tag('Usable', ({ value }) => Effect.fromNullishOr(value.resume)),
        Match.orElse(() => Effect.die('Expected a change position')),
      );
      expect(yield* changesSince(read, afterRevocation)).toHaveProperty('value.signals', []);

      yield* native.admin.unsafe(
        'update catalog.product_variants set lifecycle_state=$1, combination_key=null, combination_axis_revision=null where tenant_id=$2 and variant_id=$3',
        ['RETIRED', native.fixture.tenantId, variantId],
      );
      const moved = yield* changesSince(read, afterRevocation);
      expectTagged(moved, 'Usable');
      expect(moved).toHaveProperty('value.signals.0.owner', 'CATALOG');
      expectTagged(yield* offers.describeSelection(retired, english), 'Absent', { reason: 'NOT_SELLABLE' });
      const remaining = yield* list;
      expect(remaining.items.filter((item) => item.variantId === variantId)).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.merge(
          catalogOwnerPortsWith(ask),
          catalogPublicMediaWith(ask).pipe(
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  [CORE_MEDIA_PUBLIC_BASE_URL_VARIABLE]: 'https://obchod.cz/shell-super-app-api',
                }),
              ),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(publicationSourceServices), Effect.timeout('180 seconds')),
);
