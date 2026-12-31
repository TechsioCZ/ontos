import { readFileSync } from 'node:fs';

import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { spanText } from '../../packages/content-contracts/src/document/inline.ts';
import { convertArticle } from './import-akros-article.mts';

const asset = {
  moduleId: 'core.media',
  resourceId: '201a81a2-0645-4987-8764-7b89ee4aa87e',
  resourceType: 'core.media.asset',
  tenantId: '1fe914ae-6cc2-44a6-a206-92cf31195232',
} as const;
const fixture = (slug: string) => readFileSync(new URL(`fixtures/akros-blog/${slug}.html`, import.meta.url), 'utf-8');
const article = (slug: string) => convertArticle(fixture(slug), slug, new Map(), () => asset);

it.effect(
  'keeps the non-watermarked cover, ordered steps, list, table headings, cells and author outside body copy',
  () =>
    Effect.gen(function* coverAndBody() {
      const { document, image, warnings } = yield* article('chemicka-nebo');
      expect(image).toBe('https://www.akros.cz/data/text_page/1024_1024/kotveni.jpeg');
      expect(document.coverImage).toEqual({ alt: document.title, assetRef: asset });
      expect(document.ogImage).toEqual(document.coverImage);
      expect(document.attribution?.author).toBe('Jan Matějka');
      expect(document.attribution?.authorExperience).toContain('ČVUT');
      expect(document.blocks.filter((b) => b.type === 'mediaPlacement')).toHaveLength(0);
      const table = document.blocks.find((b) => b.type === 'comparisonTable');
      expect(table?.firstRowIsHeader).toBe(true);
      expect(spanText(table?.rows[0]?.cells['c0'] ?? [])).toBe('Kritérium');
      expect(spanText(table?.rows[1]?.cells['c2'] ?? [])).toBe('Spojení pomocí vytvrzené kotevní malty');
      expect(document.blocks.find((b) => b.type === 'procedure')?.steps[0]?.spans[0]).toMatchObject({
        emphasis: 'strong',
        text: 'Nevhodný typ kotvy pro daný podklad',
      });
      expect(document.blocks.find((b) => b.type === 'bulletList')?.items).toHaveLength(2);
      expect(warnings).not.toContain('plain text: https://www.akros.cz/kotevni-technikalepidla');
      expect(JSON.stringify(document)).toContain('https://www.akros.cz/kotevni-technikalepidla');
      expect(document.seo?.entries.find((e) => e.field === 'summary')?.text).toContain('upevnit zábradlí');
    }),
);
it.effect('retains emphasis and strong runs and preserves HTTP and contact links but rejects executable markup', () =>
  Effect.gen(function* inline() {
    const html = fixture('jak-cist-materialovy').replace(
      '</article>',
      '<p><a href="https://example.org/">Zdroj</a><br><a href="http://example.org">text</a><a href="mailto:a@example.org">mail</a><a href="tel:+420123456789">call</a><a href="data:text/html,hi">unsafe</a><script>ignored()</script><style>ignored()</style></p></article>',
    );
    const { document } = yield* convertArticle(html, 'atest', new Map(), () => asset);
    const spans = document.blocks.flatMap((b) => (b.type === 'paragraph' ? b.spans : []));
    expect(spans).toContainEqual({ emphasis: 'emphasis', text: 'heat number', type: 'text' });
    expect(spans.some((s) => s.type === 'text' && s.emphasis === 'strong')).toBe(true);
    expect(spans.filter((s) => s.type === 'link').slice(-4)).toEqual([
      { link: { target: { type: 'external', url: 'https://example.org/' }, text: 'Zdroj' }, type: 'link' },
      { link: { target: { type: 'external', url: 'http://example.org/' }, text: 'text' }, type: 'link' },
      { link: { target: { type: 'external', url: 'mailto:a@example.org' }, text: 'mail' }, type: 'link' },
      { link: { target: { type: 'external', url: 'tel:+420123456789' }, text: 'call' }, type: 'link' },
    ]);
    expect(spanText(spans)).toContain('Zdroj\ntext');
    expect(spanText(spans)).not.toContain('ignored');
  }),
);
it.effect('retains the FAQ nested in malformed source heading tags', () =>
  Effect.gen(function* malformed() {
    const { document } = yield* article('srouby-se-sestihr');
    expect(document.blocks.at(-1)).toMatchObject({ level: 3, text: 'Kdy zvolit šroub s plným závitem?' });
    expect(
      document.blocks.some((b) => b.type === 'paragraph' && spanText(b.spans).startsWith('Příruba rozkládá')),
    ).toBe(true);
  }),
);

it.effect('keeps ordinary first rows and maps only known local links inside cells and linked titles', () =>
  Effect.gen(function* linkedTable() {
    const target = {
      contentRef: {
        moduleId: 'commerce.content',
        resourceId: '6d1950a2-37f0-4132-ac48-b1a7fae72843',
        resourceType: 'commerce.content.content',
        tenantId: asset.tenantId,
      },
      type: 'content',
      useKey: 'blog-atest',
    } as const;
    const html = fixture('jak-cist-materialovy').replace(
      '</article>',
      '<h3><a href="/atest">Atesty</a></h3><table><tr><td><strong>Dokument</strong></td><td><a href="/atest?ref=blog">Atest</a></td></tr></table></article>',
    );
    const { document } = yield* convertArticle(html, 'dokument', new Map([['atest', target]]), () => asset);
    expect(document.blocks.at(-2)).toMatchObject({
      spans: [{ link: { target, text: 'Atesty' }, type: 'link' }],
      type: 'paragraph',
    });
    const table = document.blocks.find((b) => b.type === 'comparisonTable');
    expect(table?.firstRowIsHeader).toBeUndefined();
    expect(table?.rows[0]?.cells['c0']?.[0]).toMatchObject({ emphasis: 'strong', text: 'Dokument' });
    expect(table?.rows[0]?.cells['c1']?.[0]).toEqual({ link: { target, text: 'Atest' }, type: 'link' });
  }),
);

it.effect('places inline images between runs without importing banners or the author portrait', () =>
  Effect.gen(function* images() {
    const html = fixture('chemicka-nebo').replace(
      '<h2>',
      '<p>Před<a href="/detail"><img src="/data/schema.png" alt="Řez kotvou"></a>Po<img src="/data/Akros-banner-blog-3mista.jpg"></p><h2>',
    );
    const inline = { ...asset, resourceId: '910d3cc3-5c88-4549-86a5-840aa486b81f' };
    const { document } = yield* convertArticle(html, 'kotvy', new Map(), (url) =>
      url === 'https://www.akros.cz/data/schema.png' ? inline : asset,
    );
    expect(document.blocks.filter((b) => b.type === 'mediaPlacement')).toHaveLength(1);
    expect(document.blocks.slice(1, 4)).toMatchObject([
      { spans: [{ text: 'Před' }] },
      { alt: 'Řez kotvou', assetRef: inline, type: 'mediaPlacement' },
      { spans: [{ text: 'Po' }] },
    ]);
  }),
);

it.effect('imports page summaries, accordion labels and the withdrawal attachment without copying controls', () =>
  Effect.gen(function* pageDetails() {
    const html = `<main><h1>Podmínky</h1><div class="description margin-1-0 no-margin-top">Podmínky</div>
      <div class="listing-articles row"><article>
      <h2><a name="formular">Formulář</a></h2><section><p>Odesílatel: <a href="data/attachments/formular.pdf">Více</a></p></section>
      <button class="accordion-header">CENA</button><p>Podle dohody</p><button>Odeslat</button>
    </article></div></main>`;
    const { document } = yield* convertArticle(html, 'obchodni-podminky-rozcestnik', new Map(), () => asset, true);
    expect(document.blocks).toMatchObject([
      { text: 'Formulář', type: 'heading' },
      {
        spans: [
          { text: 'Odesílatel: ' },
          { link: { target: { url: 'https://www.akros.cz/data/attachments/formular.pdf' }, text: 'Více' } },
        ],
      },
      { level: 3, text: 'CENA', type: 'heading' },
      { spans: [{ text: 'Podle dohody' }] },
    ]);
  }),
);

it.effect('preserves the separate introduction and strips markup from page metadata', () =>
  Effect.gen(function* intro() {
    const html = `<meta name="description" content="<p>Nerezové materiály</p>"><main><h1>O nás</h1>
      <div class="description margin-1-0 no-margin-top">Nerezové materiály</div><article><p>Vážení zákazníci</p></article></main>`;
    const { document } = yield* convertArticle(html, 'o-nas', new Map(), () => asset, true);
    expect(document.blocks[0]).toMatchObject({ spans: [{ text: 'Nerezové materiály' }], type: 'paragraph' });
    expect(document.seo?.entries).toContainEqual({ field: 'description', text: 'Nerezové materiály' });
  }),
);

it.effect('keeps the first image and address text on pages without importing the legacy contact form', () =>
  Effect.gen(function* contacts() {
    const html = `<main><h1>Kontakty</h1><div class="text row"><img src="/data/praha.webp" alt="Praha">
      <address>Jan Novák</address><table><tr><td colspan="2"><p>Prodejna</p></td></tr>
      <tr><td>Telefon</td><td>123</td></tr></table></div><form><p>Zadejte jméno</p></form></main>`;
    const { document } = yield* convertArticle(html, 'kontakty', new Map(), () => asset, true);
    expect(document.coverImage).toBeUndefined();
    expect(document.blocks[0]).toMatchObject({ alt: 'Praha', assetRef: asset, type: 'mediaPlacement' });
    expect(document.blocks.flatMap((block) => (block.type === 'paragraph' ? [spanText(block.spans)] : []))).toEqual([
      'Jan Novák',
      'Prodejna',
      'Telefon',
      '123',
    ]);
  }),
);

it.effect('preserves resumed and lettered page clauses instead of restarting each procedure at 1', () =>
  Effect.gen(function* clauseMarkers() {
    const html = `<main><h1>GDPR</h1><article>
      <ol start="7"><li><strong>Jak dlouho Správce osobní údaje uchovává?</strong></li>
      <li>Jak je možné souhlas odvolat?</li></ol>
      <ol style="list-style-type:lower-alpha"><li>A</li><li><a href="/gdpr">GDPR</a></li></ol>
    </article></main>`;
    const { document } = yield* convertArticle(html, 'gdpr', new Map(), () => asset, true);
    expect(document.blocks).toMatchObject([
      {
        spans: [{ text: '7. ' }, { emphasis: 'strong', text: 'Jak dlouho Správce osobní údaje uchovává?' }],
        type: 'paragraph',
      },
      { spans: [{ text: '8. ' }, { text: 'Jak je možné souhlas odvolat?' }], type: 'paragraph' },
      { spans: [{ text: 'a. ' }, { text: 'A' }], type: 'paragraph' },
      { spans: [{ text: 'b. ' }, { link: { text: 'GDPR' } }], type: 'paragraph' },
    ]);
  }),
);
