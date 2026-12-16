import { expect, it } from 'effect-rstest';

import { headProblems } from '../support/document-parts.ts';
import type { HeadExpectation } from '../support/document-parts.ts';

const expected: HeadExpectation = {
  canonical: 'https://shop.example.test/cs/cs-p/a',
  hreflangs: [{ href: 'https://shop.example.test/en/en-p/a', hreflang: 'en' }],
  robots: 'index,follow',
  title: 'A',
};

const tags = [
  '<title data-rh="true">A</title>',
  '<link data-rh="true" href="https://shop.example.test/cs/cs-p/a" rel="canonical">',
  '<meta data-rh="true" content="index,follow" name="robots">',
  '<link data-rh="true" href="https://shop.example.test/en/en-p/a" hreflang="en" rel="alternate">',
  '<script data-rh="true" type="application/ld+json">{"@type":"Product"}</script>',
].join('');

it('finds nothing wrong with a document whose head holds every tag once', () => {
  expect(headProblems(`<html><head>${tags}</head><body><h1>A</h1></body></html>`, expected)).toEqual([]);
});

it('fails a document whose tags landed in the body, naming each one', () => {
  const problems = headProblems(`<html><head></head><body>${tags}<h1>A</h1></body></html>`, expected);
  expect(problems).toContain('title is not in the head');
  expect(problems).toContain('canonical is in the body');
  expect(problems).toContain('robots is in the body');
  expect(problems).toContain('hreflang en is in the body');
  expect(problems).toContain('no structured data is in the head');
  expect(problems).toContain('structured data is in the body');
});

it('fails a document with a second title, a missing hreflang or structured data that is not JSON', () => {
  const twice = `<html><head>${tags}<title>B</title></head><body></body></html>`;
  expect(headProblems(twice, expected)).toContain('the document has 2 titles');
  const missing = `<html><head>${tags.replace('hreflang="en"', 'hreflang="de"')}</head><body></body></html>`;
  expect(headProblems(missing, expected)).toContain('hreflang en is not in the head');
  const broken = `<html><head>${tags.replace('{"@type":"Product"}', '{"@type":')}</head><body></body></html>`;
  expect(headProblems(broken, expected)).toContain('a structured data script is not JSON');
});
