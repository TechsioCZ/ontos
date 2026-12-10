import { ContentIdSchema } from '@app/content-contracts/identity';
import type { PublishedContentResponse } from '@app/content-contracts/published-content';
import type { ProductSubject } from '@app/content-contracts/subject';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import {
  linkTo,
  paragraph,
  toUrl,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import { RenameContentResultSchema } from '../../shared/action-contracts.ts';
import { acceptedBody, nativeServices } from '../support/production-http.fixture.ts';
import { asJson, publishedTenant } from '../support/published.fixture.ts';
import type { Variant } from '../support/published.fixture.ts';

/*
 * Marketing copy (#1454) over the module's production HTTP assembly with real SpiceDB decisions and native PostgreSQL.
 * No Catalog deployment exists in this assembly and no Product named here exists in any: everything below happens with
 * Catalog unreachable, so a Catalog rename, reclassification, retirement or outage has no way into a binding.
 */

const useKey = 'product-marketing';
const UNVERIFIED = 'NOT_VERIFIED_BY_CONTENT';

type SubjectType = ProductSubject['resourceType'];

const catalogRef = <Type extends SubjectType>(
  tenantId: string,
  resourceType: Type,
  resourceId: string = randomUUID(),
) => ({ moduleId: 'commerce.catalog' as const, resourceId, resourceType, tenantId });
type CatalogRef = ReturnType<typeof catalogRef>;

const toProduct = (productRef: CatalogRef) => ({ productRef, type: 'product' });

const copy = (headline: string, ...blocks: readonly object[]) => ({
  blocks: [{ blockId: 'copy', headline, type: 'marketing' }, ...blocks],
  title: headline,
});

/** The Tenant's own test of one product, with everything it chose to say about where the claim comes from. */
const ownTest = (findings: string) => ({
  blockId: 'test',
  claimOrigin: 'Our own trial, not a manufacturer figure',
  conditions: '20 °C, seven days',
  findings: [words(findings)],
  method: 'Load test',
  source: { link: { target: toUrl('https://lab.example/report'), text: 'record' }, text: 'Our workshop' },
  testedOn: '2026-10-01',
  type: 'testResult',
});

/** Two products as columns: each header and value is bound to its product; the verdict is a separate block. */
const comparison = (first: CatalogRef, second: CatalogRef) => [
  {
    blockId: 'compare',
    columns: [
      { header: 'Shelf A', key: 'a', subject: first },
      { header: 'Shelf B', key: 'b', subject: second },
    ],
    rows: [
      { cells: { a: [words('80')], b: [linkTo(toProduct(second), '90')] }, label: 'Width', rowId: 'w', unit: 'cm' },
    ],
    type: 'comparisonTable',
  },
  paragraph('verdict', words('For a narrow workshop we would take A.')),
];

/** What a preview says of which revision it shows: the language, the variant and the product the copy is about. */
const PreviewSchema = Schema.Struct({
  language: Schema.String,
  revision: Schema.Struct({ document: Schema.Json, revisionId: ContentIdSchema }),
  status: Schema.String,
  subject: Schema.optionalKey(Schema.Json),
  variantId: ContentIdSchema,
});

const marketingTenant = Effect.fnUntraced(function* marketingTenant() {
  const content = yield* publishedTenant(makeContentApiRuntime);
  const { newVariant, publish, save, select, tenantId } = content;

  /** A copy about one subject, published and chosen for that subject's marketing use. */
  const chosenCopy = Effect.fnUntraced(function* chosenCopy<Document>(subject: CatalogRef, document: Document) {
    const variant = yield* newVariant('MARKETING_COPY', { subject: asJson(subject) });
    const revisionId = yield* save(variant, document);
    yield* publish(variant, revisionId);
    yield* select(variant, { subject: asJson(subject), useKey });
    return { ...variant, revisionId };
  });

  const askCopy = (subject: CatalogRef, language = 'cs', expectedContentId?: string) => {
    const asked = { context: {}, language, use: { subject, useKey } };
    return content.published(
      expectedContentId === undefined ? asked : { ...asked, expectedContentRef: content.contentRef(expectedContentId) },
    );
  };

  const preview = (variant: Variant, revisionId: string) =>
    content
      .read(content.editor, 'content-revision-preview', {
        contentId: variant.contentId,
        revisionId,
        variantId: variant.variantId,
      })
      .pipe(Effect.map((response) => Schema.decodeUnknownSync(PreviewSchema)(response.body)));

  const ref = <Type extends SubjectType>(type: Type, resourceId?: string) => catalogRef(tenantId, type, resourceId);

  return { ...content, askCopy, chosenCopy, preview, ref };
});

type MarketingTenant = Effect.Success<ReturnType<typeof marketingTenant>>;

/** The stored members of a published answer, so one that states more than it may shows. */
const membersOf = (answer: PublishedContentResponse) => Object.keys(answer).toSorted();

const storedSubject = ({ administrator, tenantId }: MarketingTenant, contentId: string) =>
  administrator`select subject, subject_key from content.content
    where tenant_id = ${tenantId} and id = ${contentId}`.pipe(Effect.orDie);

describe('marketing copy over the production HTTP assembly', () => {
  it.live(
    '1454-S01/S03/S06/S07 publishes a changed slogan in its own language for the same product reference',
    () =>
      Effect.gen(function* slogan() {
        const content = yield* marketingTenant();
        const { askCopy, changes, chosenCopy, contentRef, publish, save, set, variantRef } = content;
        const product = content.ref('commerce.catalog.product');
        const first = yield* chosenCopy(product, copy('Lehká police do dílny'));
        const before = yield* askCopy(product);
        const from = before.changePosition;

        const second = yield* save(first, copy('Police, která unese víc'), first.revisionId);
        // A draft changes nothing a reader sees.
        expect(yield* askCopy(product)).toEqual(before);
        yield* publish(first, second, 1);

        const answer = yield* askCopy(product);
        expect(answer).toMatchObject({
          blocks: [{ headline: 'Police, která unese víc', type: 'marketing' }],
          catalogVerification: UNVERIFIED,
          contentRef: contentRef(first.contentId),
          kind: 'MARKETING_COPY',
          language: 'cs',
          outcome: 'PUBLISHED',
          revisionRef: { resourceId: second },
          subject: product,
          use: { subject: product, useKey },
          variantRef: variantRef(first.variantId),
        });
        // The copy is the Tenant's words about a product: it states no visibility, price, stock or offer, and no
        // Catalog name or parameter. These are all the members it has.
        expect(membersOf(answer)).toEqual([
          'blocks',
          'catalogVerification',
          'changePosition',
          'contentRef',
          'dependencies',
          'kind',
          'language',
          'matchedTarget',
          'outcome',
          'revisionRef',
          'scope',
          'subject',
          'title',
          'titleSubjects',
          'use',
          'variantRef',
        ]);
        expect(answer.outcome === 'PUBLISHED' && Object.keys(answer.blocks[0] ?? {}).toSorted()).toEqual([
          'blockId',
          'headline',
          'subjects',
          'type',
        ]);

        const { entries } = yield* set({ context: {} });
        expect(entries).toMatchObject([
          { language: 'cs', outcome: 'PUBLISHED', revisionId: second, use: { subject: product, useKey } },
        ]);
        expect((yield* changes({ after: from, context: {} })).changes).toEqual([
          expect.objectContaining({
            contentId: first.contentId,
            kind: 'PUBLICATION_CHANGED',
            revisionId: second,
            variantId: first.variantId,
          }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1454-S04 binds only the owner reference, which no rename of Content and no word about the product moves',
    () =>
      Effect.gen(function* binding() {
        const content = yield* marketingTenant();
        const { askCopy, chosenCopy, editor, post } = content;
        const product = content.ref('commerce.catalog.product');
        const first = yield* chosenCopy(product, copy('Shelf'));
        const stored = [{ subject: product, subject_key: `commerce.catalog.product|${product.resourceId}` }];
        expect(yield* storedSubject(content, first.contentId)).toEqual(stored);

        // A name, SKU, category position or address is no part of an identity, so none is taken along with one.
        for (const described of [
          { name: 'Shelf 80' },
          { sku: 'SH-80' },
          { position: 1 },
          { url: 'https://a.example/' },
        ]) {
          const created = yield* post(editor, 'create-content', {
            internalName: 'Copy',
            kind: 'MARKETING_COPY',
            subject: { ...product, ...described },
          });
          expect(created.status, created.text).toBe(400);
          const asked = yield* content.askPublished({
            context: {},
            language: 'cs',
            use: { subject: { ...product, ...described }, useKey },
          });
          expect(asked.status, asked.text).toBe(400);
        }

        const before = yield* askCopy(product);
        yield* acceptedBody(
          RenameContentResultSchema,
          yield* post(editor, 'rename-content', {
            contentId: first.contentId,
            expectedVersion: 1,
            internalName: 'Renamed shelf copy',
          }),
        );
        expect(yield* askCopy(product)).toEqual(before);
        expect(yield* storedSubject(content, first.contentId)).toEqual(stored);
        expect(before).toMatchObject({ catalogVerification: UNVERIFIED, subject: product });
        // A product of another Tenant is refused before anything is looked up.
        const foreign = yield* content.askPublished({
          context: {},
          language: 'cs',
          use: { subject: { ...product, tenantId: randomUUID() }, useKey },
        });
        expect(foreign.status, foreign.text).toBe(422);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1454-R1/S02/S05 answers each product, variant and category only its own chosen copy, and generates none',
    () =>
      Effect.gen(function* ownCopy() {
        const content = yield* marketingTenant();
        const { askCopy, chosenCopy, editor, newVariant, post, publish, save } = content;
        // The same id as three kinds of resource is three subjects.
        const id = randomUUID();
        const product = content.ref('commerce.catalog.product', id);
        const variant = content.ref('commerce.catalog.variant', id);
        const category = content.ref('commerce.catalog.product-category', id);

        const unwritten = yield* askCopy(product);
        expect(membersOf(unwritten)).toEqual(['changePosition', 'outcome']);
        expect(unwritten.outcome).toBe('NO_SELECTION');

        const productCopy = yield* chosenCopy(product, copy('About the product'));
        // Chosen for the product only: no variant or category inherits it.
        for (const other of [variant, category, content.ref('commerce.catalog.product')]) {
          expect(yield* askCopy(other)).toMatchObject({ outcome: 'NO_SELECTION' });
        }
        yield* chosenCopy(category, copy('About the category'));
        expect(yield* askCopy(variant)).toMatchObject({ outcome: 'NO_SELECTION' });
        yield* chosenCopy(variant, copy('About the variant'));

        for (const [subject, headline] of [
          [product, 'About the product'],
          [category, 'About the category'],
          [variant, 'About the variant'],
        ] as const) {
          expect(yield* askCopy(subject)).toMatchObject({
            blocks: [{ headline }],
            catalogVerification: UNVERIFIED,
            outcome: 'PUBLISHED',
            subject,
          });
        }

        // Published but not chosen stays unchosen, and a copy cannot be chosen for a use it is not about.
        const other = content.ref('commerce.catalog.product');
        const unchosen = yield* newVariant('MARKETING_COPY', { subject: asJson(other) });
        yield* publish(unchosen, yield* save(unchosen, copy('Waiting')));
        expect(yield* askCopy(other)).toMatchObject({ outcome: 'NO_SELECTION' });
        for (const use of [{ useKey }, { subject: content.ref('commerce.catalog.product'), useKey }]) {
          const refused = yield* post(
            editor,
            'change-selection',
            asJson({
              choice: 'VARIANT',
              expectedVersion: 0,
              language: 'cs',
              target: { kind: 'TENANT' },
              use,
              variantId: productCopy.variantId,
            }),
          );
          expect(refused.status, refused.text).toBe(404);
        }
        // Copy chosen for a product answers no use that names no product.
        expect(yield* content.shown({ useKey })).toMatchObject({ outcome: 'NO_SELECTION' });

        // A channel's own wording is another variant of the same copy, about the same product, for that channel only.
        const channel = { channel: 'B2C', kind: 'CHANNEL' } as const;
        const retail = yield* newVariant('MARKETING_COPY', { contentId: productCopy.contentId, scope: channel });
        yield* publish(retail, yield* save(retail, copy('In the shop')));
        yield* content.select(retail, { subject: asJson(product), target: channel, useKey });
        const asStaff = (context: { readonly channel?: string }) =>
          content.published({ context, language: 'cs', use: { subject: product, useKey } }, editor);
        expect(yield* asStaff({ channel: 'B2C' })).toMatchObject({
          blocks: [{ headline: 'In the shop' }],
          contentRef: content.contentRef(productCopy.contentId),
          subject: product,
        });
        expect(yield* asStaff({ channel: 'B2B' })).toMatchObject({ outcome: 'NO_SELECTION' });
        expect(yield* askCopy(product)).toMatchObject({ blocks: [{ headline: 'About the product' }] });
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1454-S08/S09/R5/R6 keeps the own test and the per-product comparison with their revision and language',
    () =>
      Effect.gen(function* provenance() {
        const content = yield* marketingTenant();
        const { askCopy, chosenCopy, newVariant, preview, publish, save, select } = content;
        const first = content.ref('commerce.catalog.product');
        const second = content.ref('commerce.catalog.product');
        const tested = copy('Shelf', ownTest('Held 40 kg'), ...comparison(first, second));
        const czech = yield* chosenCopy(first, tested);
        // German says nothing about a test, so it has none: Czech is not carried over.
        const german = yield* newVariant('MARKETING_COPY', { contentId: czech.contentId, language: 'de' });
        yield* publish(german, yield* save(german, copy('Regal')));
        yield* select(german, { language: 'de', subject: asJson(first), useKey });
        const retested = copy('Shelf', ownTest('Draft: held 50 kg'), ...comparison(first, second));
        const draft = yield* save(czech, retested, czech.revisionId);

        const previewed = { language: 'cs', status: 'PREVIEW', subject: first, variantId: czech.variantId };
        expect(yield* preview(czech, czech.revisionId)).toEqual({
          ...previewed,
          revision: { document: tested, revisionId: czech.revisionId },
        });
        expect(yield* preview(czech, draft)).toEqual({
          ...previewed,
          revision: { document: retested, revisionId: draft },
        });

        const answer = yield* askCopy(first);
        expect(answer).toMatchObject({
          language: 'cs',
          outcome: 'PUBLISHED',
          revisionRef: { resourceId: czech.revisionId },
          subject: first,
        });
        expect(answer.outcome === 'PUBLISHED' ? answer.blocks.slice(1) : []).toEqual([
          {
            ...ownTest('Held 40 kg'),
            // The address of a host the Tenant has not allowed is withheld; what the source is stays stated.
            source: { link: { target: { type: 'external', usable: false }, text: 'record' }, text: 'Our workshop' },
            subjects: [],
          },
          {
            blockId: 'compare',
            columns: [
              { header: 'Shelf A', key: 'a', subject: first, subjects: [first] },
              { header: 'Shelf B', key: 'b', subject: second, subjects: [second] },
            ],
            rows: [
              {
                cells: {
                  a: [words('80')],
                  b: [
                    { link: { target: { ...toProduct(second), verification: UNVERIFIED }, text: '90' }, type: 'link' },
                  ],
                },
                label: 'Width',
                rowId: 'w',
                subjects: [second],
                unit: 'cm',
              },
            ],
            subjects: [],
            type: 'comparisonTable',
          },
          { ...paragraph('verdict', words('For a narrow workshop we would take A.')), subjects: [] },
        ]);

        const translated = yield* askCopy(first, 'de');
        expect(translated).toMatchObject({ blocks: [{ headline: 'Regal' }], language: 'de', outcome: 'PUBLISHED' });
        expect(translated.outcome === 'PUBLISHED' && translated.blocks.map(({ type }) => type)).toEqual(['marketing']);
        expect(translated).not.toHaveProperty('attribution');
        expect(translated).not.toHaveProperty('seo');
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R4 states for each copy of one set page what that copy depends on',
    () =>
      Effect.gen(function* ownDependencies() {
        const content = yield* marketingTenant();
        const { askCopy, chosenCopy, set, tenantId } = content;
        const asset = { moduleId: 'core.media', resourceId: randomUUID(), resourceType: 'core.media.asset', tenantId };
        const pictured = content.ref('commerce.catalog.product');
        const linking = content.ref('commerce.catalog.product');
        yield* chosenCopy(pictured, copy('Pictured', { assetRef: asset, blockId: 'photo', type: 'mediaPlacement' }));
        yield* chosenCopy(linking, copy('Linking', paragraph('p', linkTo(toUrl('https://maker.example/')))));

        const dependenciesOf = (subject: CatalogRef) =>
          askCopy(subject).pipe(
            Effect.map((answer) => (answer.outcome === 'PUBLISHED' ? answer.dependencies : undefined)),
          );
        const ofPictured = yield* dependenciesOf(pictured);
        const ofLinking = yield* dependenciesOf(linking);
        expect(ofPictured).toMatchObject({ assetRefs: [asset], hostKeys: [] });
        expect(ofLinking).toMatchObject({ assetRefs: [] });
        expect(ofLinking?.hostKeys).toHaveLength(1);

        const { entries } = yield* set({ context: {} });
        const stated = new Map(
          entries.map((entry) => [
            entry.use.subject?.resourceId,
            entry.outcome === 'PUBLISHED' ? entry.dependencies : undefined,
          ]),
        );
        expect(stated.get(pictured.resourceId)).toEqual(ofPictured);
        expect(stated.get(linking.resourceId)).toEqual(ofLinking);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1460-R6 names the Content whose publication changes an answer asked for it that held no text',
    () =>
      Effect.gen(function* heldAbsence() {
        const content = yield* marketingTenant();
        const { askCopy, changes, newVariant, publish, save } = content;
        const product = content.ref('commerce.catalog.product');
        const german = yield* newVariant('MARKETING_COPY', { language: 'de', subject: asJson(product) });
        const czech = yield* newVariant('MARKETING_COPY', { contentId: german.contentId });
        const ask = askCopy(product, 'cs', german.contentId);
        const changed = (after: number) =>
          changes({ after, context: {} }).pipe(Effect.map(({ changes: stated }) => stated));
        const publicationOf = (variantId: string) =>
          expect.objectContaining({ contentId: german.contentId, kind: 'PUBLICATION_CHANGED', variantId });

        const nothing = yield* ask;
        expect(nothing.outcome).toBe('NO_SELECTION');
        yield* publish(german, yield* save(german, copy('Regal')));
        const missing = yield* ask;
        expect(missing.outcome).toBe('LANGUAGE_MISSING');
        expect(yield* changed(nothing.changePosition)).toContainEqual(publicationOf(german.variantId));

        yield* publish(czech, yield* save(czech, copy('Police')));
        expect((yield* ask).outcome).toBe('NO_SELECTION');
        expect(yield* changed(missing.changePosition)).toContainEqual(publicationOf(czech.variantId));
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1454-R1/1460-S03 reports no missing language for a text that could never be chosen for the asked use',
    () =>
      Effect.gen(function* anotherSubject() {
        const content = yield* marketingTenant();
        const { askCopy, newVariant, publish, publishedVariant, save } = content;
        const [asked, other] = [content.ref('commerce.catalog.product'), content.ref('commerce.catalog.product')];
        const german = yield* newVariant('MARKETING_COPY', { language: 'de', subject: asJson(other) });
        yield* publish(german, yield* save(german, copy('Regal')));
        const page = yield* publishedVariant('PAGE', { blocks: [], title: 'Seite' }, { language: 'de' });

        // Neither the copy of another product nor a page can ever be this product's copy in any language.
        for (const expected of [german.contentId, page.contentId]) {
          const answer = yield* askCopy(asked, 'cs', expected);
          expect(membersOf(answer)).toEqual(['changePosition', 'outcome']);
          expect(answer.outcome).toBe('NO_SELECTION');
        }
        expect(yield* askCopy(other, 'cs', german.contentId)).toMatchObject({ outcome: 'LANGUAGE_MISSING' });
        // A copy asked for a use without a subject is no page's missing language either.
        expect(yield* content.shown({ useKey })).toMatchObject({ outcome: 'NO_SELECTION' });
        expect(
          yield* content.published({
            context: {},
            expectedContentRef: content.contentRef(german.contentId),
            language: 'cs',
            use: { useKey },
          }),
        ).toMatchObject({ outcome: 'NO_SELECTION' });
        expect(
          yield* content.published({
            context: {},
            expectedContentRef: content.contentRef(page.contentId),
            language: 'cs',
            use: { useKey: 'about-us' },
          }),
        ).toMatchObject({ outcome: 'LANGUAGE_MISSING' });
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1454-R1/R5 states the product of a copy in its detail and of its selections in its history',
    () =>
      Effect.gen(function* managed() {
        const content = yield* marketingTenant();
        const { chosenCopy, editor, read } = content;
        const product = content.ref('commerce.catalog.product');
        const first = yield* chosenCopy(product, copy('Shelf'));

        const detail = yield* read(editor, 'content-management-detail', { contentId: first.contentId });
        expect(detail.body).toMatchObject({ contentId: first.contentId, subject: product });
        const history = yield* read(editor, 'content-history', { contentId: first.contentId });
        expect(history.body).toMatchObject({
          events: [
            { type: 'PUBLICATION' },
            { subjectKey: `commerce.catalog.product|${product.resourceId}`, type: 'SELECTION', useKey },
          ],
        });
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );
});
