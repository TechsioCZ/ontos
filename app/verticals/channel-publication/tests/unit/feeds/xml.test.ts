import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { isXmlRepresentable } from '../../../src/domain/xml-text.ts';
import { element, serializeDocument, textElement, withAttributes } from '../../../src/feeds/xml.ts';
import { digestLayer } from '../../support/feed-world.fixture.ts';
import { childrenNamed, parseXml, textOf } from '../../support/xml-wellformed.ts';

/* #1732: the handwritten XML writer. No XML library is a dependency of the vertical. */

const write = (root: ReturnType<typeof element>) => serializeDocument(root).pipe(Effect.provide(digestLayer));
const textOfBytes = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe('XML writer (#1732)', () => {
  it.effect('escapes the five predefined characters in text and attributes, and reads back unchanged', () =>
    Effect.gen(function* escaping() {
      const value = `Tom & Jerry's <"best"> > value`;
      const { bytes } = yield* write(withAttributes(element('A', textElement('B', value)), [['k', value]]));
      const document = textOfBytes(bytes);
      expect(document).toContain('Tom &amp; Jerry&apos;s &lt;&quot;best&quot;&gt; &gt; value');
      const parsed = parseXml(document);
      expect(parsed.attributes['k']).toBe(value);
      expect(textOf(parsed, 'B')).toBe(value);
    }),
  );

  it.effect('writes UTF-8 with the declaration, keeps Czech text and astral characters as they are', () =>
    Effect.gen(function* utf8() {
      const text = 'Příliš žluťoučký kůň 🐎';
      const { bytes } = yield* write(element('A', textElement('B', text)));
      expect(textOfBytes(bytes).startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
      expect(textOf(parseXml(textOfBytes(bytes)), 'B')).toBe(text);
    }),
  );

  it.effect('is deterministic: the same tree gives the same bytes and digest, a changed value another digest', () =>
    Effect.gen(function* deterministic() {
      const tree = element('A', textElement('B', 'x'));
      const first = yield* write(tree);
      const second = yield* write(tree);
      const other = yield* write(element('A', textElement('B', 'y')));
      expect(second.sha256).toBe(first.sha256);
      expect(first.sha256).toMatch(/^[0-9a-f]{64}$/u);
      expect(other.sha256).not.toBe(first.sha256);
    }),
  );

  it.effect('writes an element without content as an empty element that reads back', () =>
    Effect.gen(function* empty() {
      const { bytes } = yield* write(element('A', element('E')));
      expect(childrenNamed(parseXml(textOfBytes(bytes)), 'E')).toHaveLength(1);
    }),
  );

  it('knows which characters XML 1.0 cannot carry, and refuses them instead of repairing them', () => {
    expect(isXmlRepresentable('ok\ttext\n')).toBe(true);
    expect(isXmlRepresentable('\u0000')).toBe(false);
    expect(isXmlRepresentable('a\u001Fb')).toBe(false);
    expect(isXmlRepresentable('￾')).toBe(false);
    expect(isXmlRepresentable('\uD800')).toBe(false);
    expect(isXmlRepresentable('🐎')).toBe(true);
  });
});

describe('Well-formedness reader used by the tests (#1732)', () => {
  const declaration = '<?xml version="1.0" encoding="UTF-8"?>\n';

  it('rejects documents that are not well formed XML 1.0', () => {
    for (const broken of [
      '<A></A>',
      `${declaration}<A><B></A>`,
      `${declaration}<A>1 & 2</A>`,
      `${declaration}<A>1 < 2</A>`,
      `${declaration}<A k=v></A>`,
      `${declaration}<A></A><B></B>`,
      `${declaration}<A>\u0001</A>`,
      `${declaration}<A>&#0;</A>`,
      `${declaration}<A></B>`,
    ]) {
      expect(() => parseXml(broken)).toThrow();
    }
  });

  it('accepts what the writer produces', () => {
    expect(parseXml(`${declaration}<A k="1"><B>x</B></A>`).children).toHaveLength(1);
  });
});
