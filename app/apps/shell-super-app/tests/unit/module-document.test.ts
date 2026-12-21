import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { renderToString } from 'react-dom/server';
import { renderElement } from '../../src/routes/module-document.ts';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { readOwnerPage, readRendererBuild, withOptionalOwnerPage } from '../../api/modules/module-document.ts';

const documentOf = (content: string) =>
  `<html><head><script>owner()</script></head><body><div data-app-id="owner" data-build-marker="release"><!--$1--><section data-modern-mf-expose="./Page">${content}</section><!--/$--></div></body></html>`;

it.effect('admits only inert content from the exact owner release and exposed page', () =>
  Effect.gen(function* admitsPage() {
    const html = documentOf('<h1>Kontakty &amp; firmy</h1><form inert><input id="name" required /></form>');
    const page = yield* readOwnerPage(html, 'owner', 'release', './Page');
    const rendered = renderToString(renderElement(page));
    expect(rendered).toContain('<h1>Kontakty &amp; firmy</h1>');
    expect(rendered).toContain('<form inert=""><input id="name" required=""/></form>');
    expect(rendered).not.toContain('owner()');
    expect(page.children).toMatchObject([
      { children: ['Kontakty & firmy'], tag: 'h1' },
      { children: [{ attributes: { id: 'name' }, tag: 'input' }], tag: 'form' },
    ]);
    yield* Effect.flip(readOwnerPage(html, 'another', 'release', './Page'));
    yield* Effect.flip(readOwnerPage(html, 'owner', 'other', './Page'));
    yield* Effect.flip(readOwnerPage(html, 'owner', 'release', './Other'));
  }),
);

it.effect.each([
  '<script>alert(1)</script>',
  '<img src="https://outside.test">',
  '<form></form>',
  '<form inert action="/change"></form>',
  '<button onclick="go()">go</button>',
  '<div style="display:none">wrong</div>',
])('rejects executable or unsupported owner content %s', (content) =>
  readOwnerPage(documentOf(content), 'owner', 'release', './Page').pipe(Effect.flip, Effect.asVoid),
);

it.effect('binds SSR to the approved UI build, not the backend marker or another manifest', () =>
  Effect.gen(function* rendererRelease() {
    const manifest = utf8ToBytes(
      '{"metaData":{"ultramodernRenderer":{"identities":{"index":{"appId":"owner","buildId":"release","renderer":"react"}}}}}',
    );
    const digest = bytesToHex(sha256(manifest));
    const build = yield* readRendererBuild(manifest, 'owner', digest);
    const html = documentOf('<h1>Contacts</h1>');
    yield* readOwnerPage(html, 'owner', build, './Page');
    yield* Effect.flip(readOwnerPage(html, 'owner', 'backend', './Page'));
    yield* Effect.flip(readRendererBuild(manifest, 'another', digest));
    yield* Effect.flip(readRendererBuild(manifest.subarray(1), 'owner', digest));
  }),
);

it.effect('uses browser rendering of the already admitted target only when the owner omitted a fragment', () =>
  Effect.gen(function* optionalOwnerPage() {
    const admitted = { entrypointKey: 'records', pinnedBuild: 'release' };
    const prepare = (html: string) =>
      withOptionalOwnerPage(
        readOwnerPage(html, 'owner', 'release', './Page').pipe(
          Effect.map((initialPage) => ({ ...admitted, initialPage })),
        ),
        admitted,
      );
    const ordinary = '<main data-app-id="owner"><h1>Records</h1></main>';
    expect(yield* prepare(ordinary)).toBe(admitted);
    expect(yield* prepare(documentOf('<h1>Records</h1>'))).toHaveProperty('initialPage');
    yield* Effect.flip(prepare('<main data-app-id="owner" data-build-marker="stale">Records</main>'));
    yield* Effect.flip(prepare('<main data-app-id="other">Records</main>'));
    yield* Effect.flip(prepare(documentOf('<h1>Records</h1>').replace('./Page', './Other')));
    const denied = new Error('test authorization denial');
    expect(yield* Effect.flip(withOptionalOwnerPage(Effect.fail(denied), admitted))).toBe(denied);
  }),
);
