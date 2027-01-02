import type { DraftBlock } from './media/placement.ts';
import { placementNode, placementOf } from './media/placement.ts';
import { readTable, tableContent } from './table/mapping.ts';
import { ContentBlockSchema } from '@app/content-contracts/document/block';
import { ContentLinkSchema } from '@app/content-contracts/document/inline';
import { SecureRandom } from 'effect/crypto';
import type { Spans } from '@app/content-contracts/document/inline';
import { ExternalUrlSchema } from '@app/content-contracts/external-url';
import type { JSONContent } from '@tiptap/core';
import { Match, Option, Record, Schema } from 'effect';

export const externalUrl = (value: string | null | undefined) =>
  Option.getOrNull(Schema.decodeUnknownOption(ExternalUrlSchema)(value));
export const freshId = () => `b-${SecureRandom.uuidV4Unsafe()}`;

const inline = (spans: Spans): JSONContent[] =>
  spans.map((span, index) => {
    // Keep boundaries even where ProseMirror would join adjacent identically formatted text.
    const boundary = { attrs: { index }, type: 'boundary' };
    if (span.type === 'link') {
      const { target, text } = span.link;
      return target.type === 'external'
        ? { marks: [boundary, { attrs: { href: target.url }, type: 'link' }], text, type: 'text' }
        : { attrs: { span }, type: 'reference' };
    }
    return {
      marks:
        span.emphasis === undefined ? [boundary] : [boundary, { type: span.emphasis === 'strong' ? 'bold' : 'italic' }],
      text: span.text,
      type: 'text',
    };
  });

const listItem = (spans: Spans): JSONContent => ({
  content: [{ content: inline(spans), type: 'paragraph' }],
  type: 'listItem',
});
export const editorDocument = (blocks: readonly DraftBlock[]): JSONContent => ({
  content:
    blocks.length === 0
      ? [{ type: 'paragraph' }]
      : blocks.map((block) => {
          const attrs = { blockId: block.blockId, original: block };
          return Match.value(block).pipe(
            Match.discriminators('type')({
              bulletList: ({ items }) => ({ attrs, content: items.map(listItem), type: 'bulletList' }),
              comparisonTable: (table) => ({ attrs, content: tableContent(table, inline), type: 'table' }),
              heading: ({ level, text }) => ({
                attrs: { ...attrs, level },
                content: [{ text, type: 'text' }],
                type: 'heading',
              }),
              mediaPlacement: placementNode,
              paragraph: ({ spans }) => ({ attrs, content: inline(spans), type: 'paragraph' }),
              procedure: ({ steps }) => ({
                attrs,
                content: steps.map((step) => listItem(step.spans)),
                type: 'orderedList',
              }),
            }),
            Match.orElse(() => ({ attrs, type: 'card' })),
          );
        }),
  type: 'doc',
});

export const originalOf = Schema.decodeUnknownOption(ContentBlockSchema);
export const referenceOf = Schema.decodeUnknownOption(
  Schema.Struct({ link: ContentLinkSchema, type: Schema.Literal('link') }),
);
const levelOf = Schema.decodeUnknownOption(Schema.Literals([2, 3, 4]));
const readInline = (node: JSONContent): Spans =>
  (node.content ?? []).flatMap<Spans[number]>((part) => {
    if (part.type === 'reference') {
      return [Option.getOrThrow(referenceOf(part.attrs?.['span']))];
    }
    const text = part.text ?? '';
    const url = Schema.decodeUnknownOption(Schema.String)(
      part.marks?.find((mark) => mark.type === 'link')?.attrs?.['href'],
    ).pipe(Option.getOrNull, externalUrl);
    if (url !== null && text.trim() !== '') {
      const before = text.slice(0, text.length - text.trimStart().length);
      const after = text.slice(text.trimEnd().length);
      return [
        ...(before === '' ? [] : [{ text: before, type: 'text' as const }]),
        { link: { target: { type: 'external', url }, text: text.trim() }, type: 'link' },
        ...(after === '' ? [] : [{ text: after, type: 'text' as const }]),
      ];
    }
    if (part.marks?.some((mark) => mark.type === 'bold') === true) {
      return [{ emphasis: 'strong', text, type: 'text' }];
    }
    if (part.marks?.some((mark) => mark.type === 'italic') === true) {
      return [{ emphasis: 'emphasis', text, type: 'text' }];
    }
    return [{ text, type: 'text' }];
  });

export const contentBlocks = (doc: JSONContent): DraftBlock[] => {
  const used = new Set<string>();
  return (doc.content ?? []).flatMap<DraftBlock>((node) => {
    const { attrs = {} } = node;
    const source: unknown = attrs['original'];
    const original = Option.getOrNull(originalOf(source));
    const id = Option.getOrNull(Schema.decodeUnknownOption(Schema.String)(attrs['blockId']));
    const blockId = id !== null && !used.has(id) ? id : freshId();
    used.add(blockId);
    const base = {
      blockId,
      ...Record.getSomes({
        claimOrigin: Option.fromNullishOr(original?.claimOrigin),
      }),
      ...Record.getSomes({ subjects: Option.fromNullishOr(original?.subjects) }),
    };
    if (node.type === 'mediaPlacement') {
      return [{ ...Option.getOrThrow(placementOf(source)), blockId }];
    }
    if (node.type === 'card' && original !== null) {
      return [{ ...original, blockId }];
    }
    if (node.type === 'table') {
      return [
        {
          ...base,
          ...readTable(node, original, readInline, freshId),
        },
      ];
    }
    if (node.type === 'heading') {
      return [
        {
          ...base,
          level: Option.getOrThrow(levelOf(node.attrs?.['level'])),
          text: (node.content ?? [])
            .map((n) => n.text)
            .join('')
            .trim(),
          type: 'heading',
        },
      ];
    }
    if (node.type === 'paragraph') {
      return (node.content?.length ?? 0) > 0 ? [{ ...base, spans: readInline(node), type: 'paragraph' }] : [];
    }
    const items = (node.content ?? []).flatMap((item) => (item.content ?? []).map(readInline));
    return node.type === 'orderedList'
      ? [{ ...base, steps: items.map((spans) => ({ spans })), type: 'procedure' }]
      : [{ ...base, items, type: 'bulletList' }];
  });
};

/** Leave structure to the editor schema. Remove presentation before style-based mark rules can run. */
export const sanitizePaste = (html: string) => {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  for (const element of parsed.querySelectorAll('script,style')) {
    element.remove();
  }
  for (const element of parsed.body.querySelectorAll('*')) {
    const url = element.localName === 'a' ? externalUrl(element.getAttribute('href')) : null;
    if (element.localName === 'img') {
      element.replaceWith(element.getAttribute('alt') ?? '');
    }
    for (const attr of element.getAttributeNames()) {
      element.removeAttribute(attr);
    }
    if (url !== null) {
      element.setAttribute('href', url);
    }
  }
  const serializer = new XMLSerializer();
  return [...parsed.body.childNodes].map((node) => serializer.serializeToString(node)).join('');
};
