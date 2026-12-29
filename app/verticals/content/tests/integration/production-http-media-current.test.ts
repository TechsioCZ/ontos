import { ContentMediaCurrentResponseSchema } from '@app/content-contracts/content-media-current';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { paragraph, words } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import { acceptedBody, nativeServices } from '../support/production-http.fixture.ts';
import type { Principal } from '../support/production-http.fixture.ts';
import { asJson, publishedTenant } from '../support/published.fixture.ts';
import type { PublishedTenant, Variant } from '../support/published.fixture.ts';
import { CONTENT_CAPABILITIES, grantContentCapabilities } from '../support/roles.fixture.ts';

/*
 * The media Current read (#1456) over the module's production HTTP assembly with real SpiceDB decisions and native
 * PostgreSQL: who may ask, what is refused before Core Media is asked, and that a failure to ask is never an answer.
 * This assembly holds no module credential, Shell or Core Media, so no case here is evidence of what Core Media says of
 * an asset: that is proven by the composed acceptance.
 */

const textOnly = (text: string) => ({ blocks: [paragraph('body', words(text))], title: 'Jen text' });

/** Who asks what is published of one variant, and in which context. */
const askMedia = (
  content: PublishedTenant,
  { contentId, variantId }: Variant,
  principal: Principal = content.editor,
  context: Record<string, string> = {},
) => content.read(principal, 'content-media-current', asJson({ contentId, context, variantId }));

const placementsOf = (content: PublishedTenant, variant: Variant, principal?: Principal) =>
  askMedia(content, variant, principal).pipe(
    Effect.flatMap((response) => acceptedBody(ContentMediaCurrentResponseSchema, response)),
  );

it.layer(nativeServices, { excludeTestServices: true })(
  'Content media Current over the production HTTP assembly',
  (suite) => {
    suite.effect(
      '1456-S06/R4/R7 answers 503 and nothing about any asset while Core Media cannot be asked, and keeps the text',
      () =>
        Effect.gen(function* cannotAsk() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { publishedVariant, select, shown, tenantId } = content;
          const asset = () => ({
            moduleId: 'core.media',
            resourceId: randomUUID(),
            resourceType: 'core.media.asset',
            tenantId,
          });
          const block = yield* publishedVariant('NAMED_BLOCK', {
            blocks: [{ alt: 'Logo dopravce', assetRef: asset(), blockId: 'logo', type: 'mediaPlacement' }],
            title: 'Dopravce',
          });
          const page = yield* publishedVariant('PAGE', {
            blocks: [
              paragraph('intro', words('Doručujeme po celé ČR.')),
              {
                blockId: 'carrier',
                blockVariantRef: content.variantRef(block.variantId),
                type: 'blockReference',
              },
            ],
            title: 'Doprava',
          });
          yield* select(page, { useKey: 'delivery' });

          const answer = yield* askMedia(content, page);
          expect(answer.status, answer.text).toBe(503);
          expect(answer.body).toMatchObject({ retryable: true });
          expect(answer.text).not.toMatch(/AVAILABLE|ABSENT|UNVERIFIED|FORBIDDEN|placements/u);
          expect(yield* shown({ useKey: 'delivery' })).toMatchObject({ outcome: 'PUBLISHED', title: 'Doprava' });
        }),
      300_000,
    );

    suite.effect(
      '1456-R6 asks only for a person with the media permission, in their Tenant, and in no company that is not theirs',
      () =>
        Effect.gen(function* whoMayAsk() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { anotherTenant, editor, fixture, publishedVariant, storefront } = content;
          const page = yield* publishedVariant('PAGE', textOnly('Bez obrázku.'));

          // A published page that places nothing is answered with no placement, and Core Media is not asked.
          expect(yield* placementsOf(content, page)).toEqual({
            contentId: page.contentId,
            placements: [],
            revisionId: page.revisionId,
            variantId: page.variantId,
          });
          // The person's own company reaches this read, which narrows Core Media's answer by it; every other Content
          // operation is Tenant-level and runs in the Tenant context whatever company is selected.
          const inOwnCompany = { ...editor, legalEntityId: fixture.legalEntityId };
          expect((yield* askMedia(content, page, inOwnCompany)).status).toBe(200);
          const management = yield* content.read(inOwnCompany, 'content-management-list', {});
          expect(management.status, management.text).toBe(200);
          const inOtherCompany = yield* askMedia(content, page, { ...editor, legalEntityId: randomUUID() });
          expect(inOtherCompany.status, inOtherCompany.text).toBe(403);

          // The storefront client holds no media permission by its workload binding.
          const client = yield* askMedia(content, page, storefront);
          expect(client.status, client.text).toBe(403);

          // Another Tenant, holding every capability of its own, learns nothing of this record.
          const outside = yield* anotherTenant;
          yield* grantContentCapabilities(outside, [
            { capabilityKeys: CONTENT_CAPABILITIES, principalId: outside.manager.principalId },
          ]);
          const foreign = yield* askMedia(content, page, outside.manager);
          expect(foreign.status, foreign.text).toBe(404);
          expect(foreign.text).not.toContain(page.revisionId);
          const foreignCompany = yield* askMedia(content, page, { ...editor, legalEntityId: outside.legalEntityId });
          expect(foreignCompany.status, foreignCompany.text).toBe(403);
        }),
      300_000,
    );

    suite.effect(
      '1456-R4 reads the Current publication only, in a context that can show the variant',
      () =>
        Effect.gen(function* currentOnly() {
          const content = yield* publishedTenant(makeContentApiRuntime);
          const { editor, newVariant, publish, publishedVariant, save, withdraw } = content;
          const draft = yield* newVariant('PAGE');
          const revisionId = yield* save(draft, textOnly('Koncept.'));
          const unpublished = yield* askMedia(content, draft);
          expect(unpublished.status, unpublished.text).toBe(409);
          yield* publish(draft, revisionId);
          expect((yield* placementsOf(content, draft)).revisionId).toBe(revisionId);
          // A newer draft changes nothing until it is published.
          yield* save(draft, textOnly('Nový koncept.'), revisionId);
          expect((yield* placementsOf(content, draft)).revisionId).toBe(revisionId);
          yield* withdraw(draft);
          expect((yield* askMedia(content, draft)).status).toBe(409);

          const retail = yield* publishedVariant('PAGE', textOnly('Pro e-shop.'), {
            scope: { channel: 'B2C', kind: 'CHANNEL' },
          });
          for (const context of [{}, { channel: 'B2B' }]) {
            const other = yield* askMedia(content, retail, editor, context);
            expect(other.status, other.text).toBe(422);
          }
          expect((yield* askMedia(content, retail, editor, { channel: 'B2C' })).status).toBe(200);
          // A Storefront context is answered only while its owner confirms it; none is deployed beside this assembly.
          const storefrontContext = yield* askMedia(content, retail, editor, {
            channel: 'B2C',
            storefrontAppId: randomUUID(),
          });
          expect(storefrontContext.status, storefrontContext.text).toBe(503);

          const crossed = yield* askMedia(content, { contentId: draft.contentId, variantId: retail.variantId });
          expect(crossed.status, crossed.text).toBe(404);
        }),
      300_000,
    );
  },
);
