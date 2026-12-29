import { ContentHistoryResponseSchema } from '@app/content-contracts/content-history';
import { spanText } from '@app/content-contracts/document/inline';
import type { PublishedContentResponse } from '@app/content-contracts/published-content';
import type { PublishedBlock } from '@app/content-contracts/published-projection';
import { PublishedWordingResponseSchema } from '@app/content-contracts/published-wording';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import {
  linkTo,
  paragraph,
  toUrl,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import {
  LAB_URL,
  OTHER_PHRASING,
  OWN_TEST,
  QUESTION,
  buyingGuide,
  guideRefs,
} from '../support/buying-guide.fixture.ts';
import { acceptedBody, nativeServices } from '../support/production-http.fixture.ts';
import { asJson, publishedTenant } from '../support/published.fixture.ts';
import type { Variant } from '../support/published.fixture.ts';
import { contentSignals } from '../support/reference-consumer.ts';

/*
 * The SEO and provenance inputs of #1457 over the module's production HTTP assembly with real SpiceDB decisions and
 * native PostgreSQL, as the storefront client receives them. No Storefront renders anything here, no search engine is
 * asked and Catalog, Pricing, Assortment and Core Media are never called: nothing below is evidence about them.
 */

/** Every member of an answer as sent: a struct would drop a member the contract does not have. */
const AnswerSchema = Schema.Record(Schema.String, Schema.Json);

/** All a published page can state. A canonical address, markup, price, score or indexing claim would be none of them. */
const PAGE_MEMBERS = new Set([
  'attribution',
  'blocks',
  'catalogVerification',
  'changePosition',
  'contentRef',
  'dependencies',
  'kind',
  'language',
  'legal',
  'matchedTarget',
  'outcome',
  'revisionRef',
  'scope',
  'seo',
  'subject',
  'title',
  'titleSubjects',
  'use',
  'variantRef',
]);

const text = (title: string, ...blocks: readonly object[]) => ({
  blocks: blocks.length === 0 ? [paragraph('p', words(title))] : blocks,
  title,
});

const entry = (field: string, written: string) => ({ field, text: written });

const publishedPage = (response: PublishedContentResponse) =>
  response.outcome === 'PUBLISHED' ? Effect.succeed(response) : Effect.die(`not published: ${response.outcome}`);

const blockOf = <Type extends PublishedBlock['type']>(blocks: readonly PublishedBlock[], type: Type) => {
  const found = blocks.find((block): block is Extract<PublishedBlock, { readonly type: Type }> => block.type === type);
  return found === undefined ? Effect.die(`no ${type} block`) : Effect.succeed(found);
};

const seoTenant = Effect.fnUntraced(function* seoTenant() {
  const content = yield* publishedTenant(makeContentApiRuntime);
  const { askPublished, editor, read, shown, tenantId } = content;

  const product = () => ({
    moduleId: 'commerce.catalog' as const,
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.product' as const,
    tenantId,
  });
  /** The published answer as the storefront client receives it, member for member. */
  const answerOf = <Input>(input: Input) =>
    askPublished(input).pipe(Effect.flatMap((response) => acceptedBody(AnswerSchema, response)));
  const page = (options?: Parameters<typeof shown>[0]) => shown(options).pipe(Effect.flatMap(publishedPage));
  const wording = (variant: Variant) =>
    read(editor, 'published-wording', asJson({ contentId: variant.contentId, variantId: variant.variantId })).pipe(
      Effect.flatMap((response) => acceptedBody(PublishedWordingResponseSchema, response)),
    );
  const history = (contentId: string) =>
    read(editor, 'content-history', { contentId }).pipe(
      Effect.flatMap((response) => acceptedBody(ContentHistoryResponseSchema, response).pipe(Effect.as(response.text))),
    );

  return { ...content, answerOf, history, page, product, wording };
});

/** The block each of the kinds built around one cannot be without, beside the structure every kind may hold. */
const OWN_BLOCK = {
  BANNER: [{ blockId: 'own', headline: 'Zima', type: 'banner' }],
  COLLECTION: [{ blockId: 'own', label: 'Tip', target: toUrl(LAB_URL), type: 'collectionItem' }],
  MARKETING_COPY: [{ blockId: 'own', headline: 'Alfa', type: 'marketing' }],
} as const;

const KINDS = [
  'PAGE',
  'ARTICLE',
  'SERVICE_PAGE',
  'LEGAL_PAGE',
  'NAMED_BLOCK',
  'MARKETING_COPY',
  'BANNER',
  'COLLECTION',
] as const;

const questionBlock = {
  answer: [words('Celý den.')],
  blockId: 'how-long',
  question: QUESTION,
  type: 'questionAnswer',
};

const externalSourcesScenario = Effect.gen(function* externalSources() {
  const content = yield* seoTenant();
  const { decideHost, page, publishedVariant, select } = content;
  const sourced = {
    attribution: { sources: [{ link: { target: toUrl(LAB_URL), text: 'Protokol z měření' }, text: 'Deník' }] },
    blocks: [
      paragraph('p', words('Viz '), linkTo(toUrl(LAB_URL), 'postup měření'), words('.')),
      {
        blockId: 'test',
        findings: [words('Čaj zůstal teplý.')],
        source: { link: { target: toUrl(LAB_URL), text: 'Záznam' }, text: 'Dílna' },
        type: 'testResult',
      },
    ],
    title: 'Zdroje',
  };
  const variant = yield* publishedVariant('ARTICLE', sourced);
  yield* select(variant);
  yield* decideHost('lab.example', true);

  /** Where each of the three sources stands in the answer, with the words it keeps either way. */
  const sourcesOf = Effect.map(page(), ({ attribution, blocks, dependencies }) => ({
    hostKeys: dependencies.hostKeys,
    links: [
      ...(attribution?.sources ?? []).map(({ link }) => link),
      ...blocks.flatMap((block) => {
        if (block.type === 'testResult') {
          return [block.source?.link];
        }
        return block.type === 'paragraph'
          ? block.spans.flatMap((span) => (span.type === 'link' ? [span.link] : []))
          : [];
      }),
    ],
  }));
  const anchors = ['Protokol z měření', 'postup měření', 'Záznam'];
  const allowed = yield* sourcesOf;
  // Nothing beside the address says OntOS looked at the site or believes it.
  expect(allowed.links).toEqual(
    anchors.map((anchor) => ({ target: { type: 'external', url: LAB_URL, usable: true }, text: anchor })),
  );

  yield* decideHost('lab.example', false);
  const revoked = yield* sourcesOf;
  expect(revoked.links).toEqual(allowed.links);
  expect(revoked.hostKeys).toEqual(allowed.hostKeys);
  expect(revoked.hostKeys).toEqual([]);
});

it.layer(nativeServices, { excludeTestServices: true })(
  'Content SEO and provenance inputs over the production HTTP assembly',
  (suite) => {
    suite.effect(
      '1457-R1/R5 takes search texts, structure, provenance and typed links for every kind, per revision',
      () =>
        Effect.gen(function* everyKind() {
          const content = yield* seoTenant();
          const { newVariant, page, post, product, publish, save, select } = content;
          const named = product();
          const source = { link: { target: toUrl(LAB_URL), text: 'Protokol' }, text: 'Deník' };
          const answered = yield* Effect.forEach(
            KINDS,
            (kind) =>
              Effect.gen(function* oneKind() {
                const subject = kind === 'MARKETING_COPY' ? asJson(named) : undefined;
                const variant = yield* newVariant(kind, subject === undefined ? {} : { subject });
                const own =
                  kind === 'BANNER' || kind === 'COLLECTION' || kind === 'MARKETING_COPY' ? OWN_BLOCK[kind] : [];
                const document = {
                  attribution: { author: kind, sources: [source] },
                  blocks: [
                    { blockId: 'heading', level: 2, text: 'Přehled', type: 'heading' },
                    {
                      blockId: 'list',
                      items: [[linkTo({ productRef: named, type: 'product' }, 'Alfa')]],
                      type: 'bulletList',
                    },
                    ...own,
                  ],
                  seo: { entries: [{ ...entry('description', `Popis ${kind}`), subjects: [named] }] },
                  title: kind,
                };
                const revisionId = yield* save(variant, document);
                yield* publish(variant, revisionId);
                const useKey = `kind-${kind.toLowerCase().replaceAll('_', '-')}`;
                const use = subject === undefined ? { useKey } : { subject, useKey };
                yield* select(variant, use);
                const answer = yield* page(use);

                // A banner or a collection holds no question and answer; every other kind may.
                const asking = yield* post(
                  content.editor,
                  'save-revision',
                  asJson({
                    contentId: variant.contentId,
                    document: { ...document, blocks: [...document.blocks, questionBlock] },
                    expectedHeadRevisionId: revisionId,
                    variantId: variant.variantId,
                  }),
                );
                return { answer, asked: asking.status, kind, revisionId };
              }),
            { concurrency: 1 },
          );

          for (const { answer, kind, revisionId } of answered) {
            expect(answer).toMatchObject({
              attribution: { author: kind, sources: [{ link: { text: 'Protokol' }, text: 'Deník' }] },
              kind,
              language: 'cs',
              revisionRef: { resourceId: revisionId },
              seo: { entries: [{ field: 'description', subjects: [named], text: `Popis ${kind}` }] },
            });
            expect(answer.blocks.slice(0, 2)).toMatchObject([
              { text: 'Přehled', type: 'heading' },
              { items: [[{ link: { target: { productRef: named, type: 'product' }, text: 'Alfa' } }]] },
            ]);
          }
          expect(answered.filter(({ asked }) => asked !== 200).map(({ asked, kind }) => [kind, asked])).toEqual([
            ['BANNER', 422],
            ['COLLECTION', 422],
          ]);
        }),
      120_000,
    );

    suite.effect(
      '1457-S01/S04/S05/S11/R1/R4 answers the Czech SEO texts of the exact revision and decides nothing from them',
      () =>
        Effect.gen(function* suppliedTexts() {
          const content = yield* seoTenant();
          const { answerOf, product, publishedVariant, save, select, tenantId } = content;
          const thermos = product();
          const seo = {
            entries: [
              entry('title', 'Termoska Alfa'),
              entry('description', 'Drží čaj teplý celý den. Za 499 Kč, skladem.'),
              entry('summary', 'Ocelová termoska 0,75 l.'),
              entry('shareTitle', 'Alfa na výlet'),
              entry('shareDescription', 'Vyzkoušeli jsme ji v mrazu.'),
            ],
            publisher: { about: 'Prodejna outdoorového vybavení', contact: 'Poradna v prodejně', name: 'Dílna' },
          };
          const document = {
            blocks: [{ blockId: 'copy', headline: 'Alfa', type: 'marketing' }],
            seo,
            title: 'Alfa',
          };
          const copy = yield* publishedVariant('MARKETING_COPY', document, { subject: asJson(thermos) });
          const asked = { subject: asJson(thermos), useKey: 'product-marketing' };
          yield* select(copy, asked);
          // A newer draft changes nothing that is read.
          yield* save(copy, { ...document, seo: { entries: [entry('title', 'Koncept')] } }, copy.revisionId);

          const answer = yield* answerOf({ context: {}, language: 'cs', use: asked });

          expect(answer).toMatchObject({
            language: 'cs',
            outcome: 'PUBLISHED',
            revisionRef: { resourceId: copy.revisionId, tenantId },
            subject: thermos,
            title: 'Alfa',
          });
          // The texts are the supplied ones, each also saying which products of its own it names: none here.
          expect(answer['seo']).toEqual({
            entries: seo.entries.map((stated) => ({ ...stated, subjects: [] })),
            publisher: { ...seo.publisher, subjects: [] },
          });
          // A price or stock claim stays words: no member states a price, availability, address, score or citation.
          expect(Object.keys(answer).filter((member) => !PAGE_MEMBERS.has(member))).toEqual([]);
          expect(answer).not.toHaveProperty('attribution');
        }),
      120_000,
    );

    suite.effect(
      '1457-S02/S06/S13/R1 reports an absent SEO text as absent and takes none from another revision or language',
      () =>
        Effect.gen(function* absentTexts() {
          const content = yield* seoTenant();
          const { contentRef, newVariant, page, publish, published, publishedVariant, save, select, shown } = content;
          const described = { ...text('Termosky'), seo: { entries: [entry('description', 'Popis termosek.')] } };
          const czech = yield* publishedVariant('PAGE', described);
          yield* select(czech);
          const german = yield* publishedVariant(
            'PAGE',
            { ...text('Thermosflaschen'), seo: { entries: [entry('description', 'Beschreibung.')] } },
            { contentId: czech.contentId, language: 'de' },
          );
          yield* select(german, { language: 'de' });

          // The next revision drops the description and keeps a title: the earlier one is not carried over.
          const titledOnly = { ...text('Termosky'), seo: { entries: [entry('title', 'Termosky na výlet')] } };
          const second = yield* save(czech, titledOnly, czech.revisionId);
          yield* publish(czech, second, 1);
          expect((yield* page()).seo).toEqual({ entries: [{ ...entry('title', 'Termosky na výlet'), subjects: [] }] });

          // A revision with no SEO input has no SEO member at all, whatever its title or the other language says.
          const third = yield* save(czech, text('Termosky'), second);
          yield* publish(czech, third, 2);
          const bare = yield* page();
          expect(bare).not.toHaveProperty('seo');
          expect(bare).not.toHaveProperty('attribution');
          expect((yield* page({ language: 'de' })).seo?.entries).toMatchObject([{ text: 'Beschreibung.' }]);

          // Each way of having no text is its own outcome, and none of them carries an SEO text.
          const slovak = { context: {}, expectedContentRef: contentRef(czech.contentId), language: 'sk' };
          expect(yield* published({ ...slovak, use: { useKey: 'about-us' } })).toMatchObject({
            outcome: 'LANGUAGE_MISSING',
          });
          const draftOnly = yield* newVariant('PAGE');
          yield* save(draftOnly, described);
          yield* select(draftOnly, { useKey: 'draft-only' });
          const absences = yield* Effect.all(
            [shown({ useKey: 'unchosen' }), shown({ useKey: 'draft-only' }), shown({ language: 'sk' })],
            { concurrency: 1 },
          );
          yield* content.withdraw(czech, 3);
          const withdrawn = yield* shown();
          expect([...absences, withdrawn].map(({ outcome }) => outcome)).toEqual([
            'NO_SELECTION',
            'SELECTED_NOT_PUBLISHED',
            'NO_SELECTION',
            'SELECTED_WITHDRAWN',
          ]);
          for (const absence of [...absences, withdrawn]) {
            expect(absence).not.toHaveProperty('seo');
            expect(absence).not.toHaveProperty('title');
          }
        }),
      120_000,
    );

    suite.effect(
      '1457-S12/R2 keeps the supplied test date through a typo fix and invents no reviewer or update date',
      () =>
        Effect.gen(function* typoOnly() {
          const content = yield* seoTenant();
          const { page, publish, publishedVariant, save, select, tenantId } = content;
          const records = {
            chartAssetId: randomUUID(),
            firstProductId: randomUUID(),
            secondProductId: randomUUID(),
            tenantId,
          };
          const original = buyingGuide(records, { intro: 'Která termoska udrží čaj teplý?!' });
          const guide = yield* publishedVariant('ARTICLE', original);
          yield* select(guide);
          const before = yield* page();

          const corrected = yield* save(guide, buyingGuide(records), guide.revisionId);
          yield* publish(guide, corrected, 1);
          const after = yield* page();

          expect(after.revisionRef.resourceId).toBe(corrected);
          expect(after.attribution).toEqual(before.attribution);
          expect(after.attribution).toMatchObject({ factualUpdatedOn: '2026-10-20', testedOn: OWN_TEST.testedOn });
          expect(after.attribution).not.toHaveProperty('reviewer');
          expect(yield* blockOf(after.blocks, 'testResult')).toEqual(yield* blockOf(before.blocks, 'testResult'));

          // Dates the Tenant stops supplying are gone: publishing states no date of its own in their place.
          const { attribution: _attribution, ...unattributed } = buyingGuide(records);
          const last = yield* save(guide, unattributed, corrected);
          yield* publish(guide, last, 2);
          expect(yield* page()).not.toHaveProperty('attribution');
        }),
      120_000,
    );

    suite.effect(
      '1462-S15/R2 reads one guide revision whole beside a newer draft, then the change, and no text once withdrawn',
      () =>
        Effect.gen(function* guideLifecycle() {
          const content = yield* seoTenant();
          const { askPublished, askSet, page, publish, publishedVariant, save, select, tenantId, withdraw } = content;
          const records = {
            chartAssetId: randomUUID(),
            firstProductId: randomUUID(),
            secondProductId: randomUUID(),
            tenantId,
          };
          const guide = yield* publishedVariant('ARTICLE', buyingGuide(records));
          yield* select(guide, { useKey: 'thermos-guide' });
          const asked = { context: {}, language: 'cs', use: { useKey: 'thermos-guide' } };
          const published = yield* page({ useKey: 'thermos-guide' });

          const { attribution, ...rest } = buyingGuide(records, { intro: 'Přepsaný úvod z rozpracované verze' });
          const rewritten = { ...rest, attribution: { ...attribution, method: 'Metoda z rozpracované verze' } };
          const draft = yield* save(guide, rewritten, guide.revisionId);

          // The draft changes nothing: the answer is still the whole published revision and holds nothing newer.
          const beside = yield* askPublished(asked);
          expect(yield* page({ useKey: 'thermos-guide' })).toEqual(published);
          expect(published.revisionRef.resourceId).toBe(guide.revisionId);
          expect(published.attribution?.method).toBe(attribution.method);
          expect(beside.text).not.toContain('rozpracované');
          expect(beside.text).not.toContain(draft);

          // Published, the change replaces the revision whole.
          yield* publish(guide, draft, 1);
          const changed = yield* askPublished(asked);
          const after = yield* page({ useKey: 'thermos-guide' });
          expect(after.revisionRef.resourceId).toBe(draft);
          expect(after.attribution?.method).toBe('Metoda z rozpracované verze');
          expect(changed.text).toContain('Přepsaný úvod');
          expect(changed.text).not.toContain(attribution.method);
          expect(changed.text).not.toContain(guide.revisionId);

          yield* withdraw(guide, 2);

          const withdrawn = yield* askPublished(asked);
          const listed = yield* askSet({ context: {} });
          expect(withdrawn.body, withdrawn.text).toMatchObject({ outcome: 'SELECTED_WITHDRAWN' });
          expect(listed.status, listed.text).toBe(200);
          for (const { text: raw } of [withdrawn, listed]) {
            for (const word of ['Termoska', 'úvod', 'Dílenský', 'Jana Nováková', 'Jak vybrat']) {
              expect(raw).not.toContain(word);
            }
          }
        }),
      120_000,
    );

    suite.effect(
      '1457-R3 keeps the editors’ note about who asked out of every public answer, history and signal',
      () =>
        Effect.gen(function* privateNote() {
          const content = yield* seoTenant();
          const { askChanges, askPublished, askSet, editor, history, newVariant, post, publish, read, save, select } =
            content;
          const questioner = `tazatel-${randomUUID()}@example.org`;
          const asked = {
            answer: [words('Celý den.')],
            blockId: 'how-long',
            question: QUESTION,
            type: 'questionAnswer',
          };
          const variant = yield* newVariant('ARTICLE');
          const revisionId = yield* save(variant, text('Otázky', asked), undefined, `Ptal se ${questioner}`);
          yield* publish(variant, revisionId);
          yield* select(variant);

          const { contentId, variantId } = variant;
          const answers = [
            yield* askPublished({ context: {}, language: 'cs', use: { useKey: 'about-us' } }),
            yield* askSet({ context: {} }),
            yield* askChanges({ after: 0, context: {} }),
            yield* read(editor, 'published-wording', { contentId, variantId }),
          ];
          const signals = yield* contentSignals(content);
          expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
          expect(signals.length).toBeGreaterThan(0);
          const heard = [
            ...answers.map((response) => response.text),
            yield* history(contentId),
            yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(signals),
          ];
          expect(heard.filter((said) => said.includes(questioner) || said.includes('Ptal se'))).toEqual([]);
          // Staff who may preview the revision still read it.
          const preview = yield* read(editor, 'content-revision-preview', { contentId, revisionId, variantId });
          expect(preview.text).toContain(questioner);

          // There is no field for the person who asked, so none can be published by mistake.
          const named = text('Otázky', { ...asked, askedBy: questioner });
          const refused = yield* post(
            editor,
            'save-revision',
            asJson({ contentId, document: named, expectedHeadRevisionId: revisionId, variantId }),
          );
          expect(refused.status, refused.text).toBe(400);
          expect(refused.text).not.toContain(questioner);
        }),
      120_000,
    );

    suite.effect(
      '1457-S07/S08/R5 keeps source addresses and anchor text independent of host administration',
      () => externalSourcesScenario,
      120_000,
    );

    suite.effect(
      '1457-R4 blocks no publication for missing or poor SEO input and holds no claim of another owner',
      () =>
        Effect.gen(function* noQualityGate() {
          const content = yield* seoTenant();
          const { editor, newVariant, page, post, publishedVariant, select } = content;
          // Repeated and stuffed titles, a test without method or date, a source without a link, an image with neither
          // alternative text nor the decorative mark, and no description or author.
          const poor = {
            attribution: { sources: [{ text: 'někde' }] },
            blocks: [
              { blockId: 'test', findings: [words('Nejlepší nejlepší nejlepší.')], type: 'testResult' },
              {
                assetRef: {
                  moduleId: 'core.media',
                  resourceId: randomUUID(),
                  resourceType: 'core.media.asset',
                  tenantId: content.tenantId,
                },
                blockId: 'photo',
                type: 'mediaPlacement',
              },
            ],
            seo: { entries: Array.from({ length: 3 }, () => entry('title', 'termoska termoska termoska')) },
            title: 'Termoska',
          };
          const variant = yield* publishedVariant('ARTICLE', poor);
          yield* select(variant);
          expect((yield* page()).seo?.entries).toHaveLength(3);

          const { contentId, variantId } = yield* newVariant('ARTICLE');
          const claims = [
            { ...text('A'), canonicalUrl: 'https://shop.example/a' },
            { ...text('A'), slug: 'a' },
            { ...text('A'), seo: { entries: [entry('canonical', 'https://shop.example/a')] } },
            { ...text('A'), seo: { entries: [], metaDescription: 'x' } },
            { ...text('A'), structuredData: { price: 499 } },
            { ...text('A'), seo: { entries: [{ ...entry('title', 'x'), score: 90 }] } },
          ];
          const refused = yield* Effect.forEach(
            claims,
            (document) => post(editor, 'save-revision', asJson({ contentId, document, variantId })),
            { concurrency: 1 },
          );
          expect(refused.map(({ status }) => status)).toEqual(claims.map(() => 400));
        }),
      120_000,
    );

    suite.effect(
      '1457-R6/R7/E01/S10 hands the whole meaning of the buying guide from one published revision',
      () =>
        Effect.gen(function* buyingGuideMeaning() {
          const content = yield* seoTenant();
          const { decideHost, page, publishedVariant, select, set, tenantId } = content;
          const records = {
            chartAssetId: randomUUID(),
            firstProductId: randomUUID(),
            secondProductId: randomUUID(),
            tenantId,
          };
          const { chart, first, second } = guideRefs(records);
          const guide = yield* publishedVariant('ARTICLE', buyingGuide(records));
          yield* select(guide, { useKey: 'thermos-guide' });
          yield* decideHost('lab.example', true);

          // One answer; nothing below reads anything else about the guide.
          const answer = yield* page({ useKey: 'thermos-guide' });
          const { attribution, blocks, language, revisionRef, seo } = answer;

          expect(language).toBe('cs');
          expect(revisionRef.resourceId).toBe(guide.revisionId);
          expect(blocks.map(({ type }) => type)).toEqual([
            'paragraph',
            'heading',
            'comparisonTable',
            'mediaPlacement',
            'testResult',
            'heading',
            'procedure',
            'questionAnswer',
          ]);

          // Which product has which value of which measure, in which unit.
          const table = yield* blockOf(blocks, 'comparisonTable');
          expect(
            table.rows.map(({ cells, label, subjects }) => ({
              label,
              subjects,
              values: table.columns.map(({ header, key, unit }) => [header, spanText(cells[key] ?? []), unit]),
            })),
          ).toEqual([
            {
              label: 'Termoska Alfa',
              subjects: [first],
              values: [
                ['Teplota po 12 hodinách', '62', '°C'],
                ['Hmotnost', '540', 'g'],
              ],
            },
            {
              label: 'Termoska Beta',
              subjects: [second],
              values: [
                ['Teplota po 12 hodinách', '55', '°C'],
                ['Hmotnost', '410', 'g'],
              ],
            },
          ]);

          // The care steps in their order.
          const care = yield* blockOf(blocks, 'procedure');
          expect(care.steps.map(({ spans }) => spanText(spans))).toEqual([
            'Vypláchněte ji teplou vodou.',
            'Vyčistěte uzávěr kartáčkem.',
            'Nechte ji otevřenou vyschnout.',
          ]);

          // The chart says what it shows without the file: its text, the table it draws and that table's products.
          const image = yield* blockOf(blocks, 'mediaPlacement');
          expect(image).toMatchObject({
            alt: 'Sloupcový graf: po 12 hodinách má Alfa 62 °C a Beta 55 °C.',
            assetRef: chart,
            dataBlockId: table.blockId,
            subjects: [first, second],
            summary: [words('Alfa drží teplo déle, Beta je lehčí.')],
          });
          expect(answer.dependencies.assetRefs).toEqual([chart]);

          // The own test with its method, its limits, its date and the products it is about.
          expect(yield* blockOf(blocks, 'testResult')).toMatchObject({ ...OWN_TEST, subjects: [first, second] });

          // Two phrasings, one passage, about one product; the guide stays one page.
          const questions = blocks.filter(({ type }) => type === 'questionAnswer');
          expect(questions).toMatchObject([
            { otherPhrasings: [OTHER_PHRASING], question: QUESTION, subjects: [first] },
          ]);
          expect((yield* set({ context: {} })).entries).toMatchObject([{ use: { useKey: 'thermos-guide' } }]);

          // Who says it and from where, with no reviewer where none was supplied.
          expect(attribution).toEqual({
            author: 'Jana Nováková',
            authorExperience: 'Deset sezon testuje outdoorové vybavení',
            factualUpdatedOn: '2026-10-20',
            method: 'Vlastní měření v dílně',
            sources: [
              {
                link: { target: { type: 'external', url: LAB_URL, usable: true }, text: 'Protokol z měření' },
                text: 'Dílenský deník',
              },
            ],
            subjects: [],
            testedOn: OWN_TEST.testedOn,
          });

          // A text for search that is about a product names it, as the summary does both; the others are about none.
          expect(seo?.entries.map(({ field, subjects }) => [field, subjects])).toEqual([
            ['title', []],
            ['description', []],
            ['summary', [first, second]],
            ['description', [second]],
          ]);
          expect(answer.catalogVerification).toBe('NOT_VERIFIED_BY_CONTENT');
        }),
      120_000,
    );
  },
);
