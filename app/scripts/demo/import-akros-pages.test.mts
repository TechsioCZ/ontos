import { readFileSync } from 'node:fs';

import { Effect } from 'effect';
import { expect, it, rs } from 'effect-rstest';

import { convertArticle } from './import-akros-article.mts';
import { pageAddresses, resolveImportTarget } from './import-akros-blog.mts';

const slug = 'obchodni-podminky';
const byName = new Map([[`AKROS page: ${slug}`, 'named']]);
const variant = { language: 'cs', scope: { kind: 'TENANT' }, variantId: 'czech' };
const callWith = (...answers: readonly unknown[]) => {
  const call = rs.fn<Parameters<typeof resolveImportTarget>[0]>();
  for (const answer of answers) {
    call.mockReturnValueOnce(Effect.succeed(answer));
  }
  return call;
};

it.effect('keeps the selected page as a link target without scheduling a replacement or publishing its draft', () =>
  Effect.gen(function* selectedPage() {
    const call = callWith(
      { selections: [{ choice: 'VARIANT', contentId: 'selected', language: 'cs', variantId: 'czech' }] },
      {
        kind: 'LEGAL_PAGE',
        variants: [
          { ...variant, headRevisionId: 'draft', publication: { publishedRevisionId: 'staff', state: 'PUBLISHED' } },
        ],
      },
    );
    expect(yield* resolveImportTarget(call, slug, true, byName)).toMatchObject({ contentId: 'selected', keep: true });
    expect(call.mock.calls.map(([route]) => route)).toEqual([
      '/reads/content-selection-list',
      '/reads/content-management-detail',
    ]);
  }),
);

it.effect('does not reselect an explicitly emptied or removed page', () =>
  Effect.gen(function* emptySelection() {
    for (const choice of ['NONE', 'UNSET']) {
      const call = callWith({ selections: [{ choice, language: 'cs' }] });
      expect((yield* Effect.flip(resolveImportTarget(call, slug, true, new Map()))).reason).toContain(choice);
      expect(call).toHaveBeenCalledTimes(1);
    }
  }),
);

it.effect('resumes a named empty variant but never adopts a saved page revision by name', () =>
  Effect.gen(function* namedPage() {
    const saved = callWith(
      { selections: [] },
      { kind: 'LEGAL_PAGE', variants: [{ ...variant, headRevisionId: 'staff' }] },
    );
    expect((yield* Effect.flip(resolveImportTarget(saved, slug, true, byName))).reason).toContain(slug);
    const empty = callWith({ selections: [] }, { kind: 'LEGAL_PAGE', variants: [variant] });
    expect(yield* resolveImportTarget(empty, slug, true, byName)).toMatchObject({
      contentId: 'named',
      keep: false,
      variant,
    });
  }),
);

const legacyPage = (page: string) =>
  convertArticle(
    readFileSync(new URL(`fixtures/akros-legacy-pages/html/${page}.html`, import.meta.url), 'utf-8'),
    page,
    new Map(),
    () => ({
      moduleId: 'core.media',
      resourceId: '201a81a2-0645-4987-8764-7b89ee4aa87e',
      resourceType: 'core.media.asset',
      tenantId: '1fe914ae-6cc2-44a6-a206-92cf31195232',
    }),
    true,
  ).pipe(Effect.map(({ document }) => document));

it.effect('offers the PDF behind a catalogue picture and names the links the import has to resolve', () =>
  Effect.gen(function* catalogues() {
    const document = yield* legacyPage('katalogy-ke-stazeni');
    expect(document.blocks.at(-1)).toMatchObject({
      alt: 'Katalog solar',
      caption: [{ link: { text: 'Stáhnout PDF: Katalog solar' }, type: 'link' }],
      type: 'mediaPlacement',
    });
    expect(pageAddresses([document])).toEqual({
      catalog: new Set(),
      files: new Set([
        'data/upload/files/katalog_spojovaci.pdf',
        'data/upload/files/katalog_hutni.pdf',
        'data/upload/files/solar.pdf',
      ]),
      pages: new Set(['kontakty']),
    });
    expect(pageAddresses([yield* legacyPage('mechanicke-vlastnosti')]).catalog).toEqual(
      new Set(['kategorie/srouby', 'kategorie/matice']),
    );
  }),
);

it.effect('leaves an empty table cell out and keeps the values of its row in their columns', () =>
  Effect.gen(function* emptyCell() {
    const { blocks } = yield* legacyPage('mechanicke-vlastnosti');
    const [, rows] = blocks.flatMap((block) => (block.type === 'comparisonTable' ? [block.rows] : []));
    expect(rows?.[1]?.cells).not.toHaveProperty('c0');
    expect(rows?.[1]?.cells['c1']).toEqual([{ text: 'A1, A2', type: 'text' }]);
  }),
);

it.effect('publishes an information page the old shop left empty as its title alone', () =>
  Effect.gen(function* emptyPage() {
    expect(yield* legacyPage('kariera')).toMatchObject({ blocks: [], title: 'Kariéra' });
  }),
);
