import { renderToString } from 'react-dom/server';
import { renderElement } from '../../src/routes/module-document.ts';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { readOwnerPage } from '../../api/modules/module-document.ts';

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
