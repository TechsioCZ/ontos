import { mediaPlacement } from './media/media-node.tsx';
import { tableExtensions } from './table/extensions.ts';
import { Option, Record, Schema } from 'effect';
import { Extension, Mark, Node } from '@tiptap/core';
import { Bold } from '@tiptap/extension-bold';
import { Heading } from '@tiptap/extension-heading';
import { Italic } from '@tiptap/extension-italic';
import { Link } from '@tiptap/extension-link';
import { ListItem } from '@tiptap/extension-list';
import { Plugin } from '@tiptap/pm/state';
import { StarterKit } from '@tiptap/starter-kit';
import { externalUrl, freshId, originalOf, referenceOf } from './article-body.ts';

const identity = Extension.create({
  addGlobalAttributes() {
    return [
      {
        attributes: {
          blockId: { default: null, keepOnSplit: false, rendered: false },
          original: { default: null, keepOnSplit: false, rendered: false },
        },
        types: ['paragraph', 'heading', 'bulletList', 'orderedList', 'card', 'mediaPlacement', 'table'],
      },
    ];
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, _, state) {
          if (!transactions.some((transaction) => transaction.docChanged)) {
            return null;
          }
          const seen = new Set<string>();
          const { tr } = state;
          state.doc.descendants((node, pos) => {
            const id = Option.getOrNull(Schema.decodeUnknownOption(Schema.String)(node.attrs['blockId']));
            if (id === null || seen.has(id)) {
              tr.setNodeAttribute(pos, 'blockId', freshId());
            } else {
              seen.add(id);
            }
            return false;
          });
          return tr.docChanged ? tr : null;
        },
      }),
    ];
  },
  name: 'identity',
});

const cardLabels: Readonly<Record<string, string>> = {
  banner: 'Banner',
  blockReference: 'Odkaz na blok',
  collectionItem: 'Položka kolekce',
  marketing: 'Marketingový text',
  mediaPlacement: 'Média',
  questionAnswer: 'Otázka a odpověď',
  testResult: 'Výsledek testu',
};
const card = Node.create({
  atom: true,
  draggable: true,
  group: 'block',
  name: 'card',
  renderHTML({ node }) {
    const block = Option.getOrThrow(originalOf(node.attrs['original']));
    const label = Option.getOrElse(Record.get(cardLabels, block.type), () => block.type);
    return [
      'div',
      { class: 'my-200 cursor-grab rounded-md border border-border-primary p-200', contenteditable: 'false' },
      `⠿ ${label} · ${block.blockId} — pouze pro čtení`,
    ];
  },
  selectable: true,
});
const reference = Node.create({
  addAttributes() {
    return { span: { default: null, rendered: false } };
  },
  atom: true,
  draggable: true,
  group: 'inline',
  inline: true,
  name: 'reference',
  renderHTML({ node }) {
    return [
      'span',
      { class: 'rounded-md border border-border-primary px-100', contenteditable: 'false' },
      `↗ ${Option.getOrThrow(referenceOf(node.attrs['span'])).link.text}`,
    ];
  },
});
const boundary = Mark.create({
  addAttributes() {
    return { index: { default: null, rendered: false } };
  },
  inclusive: false,
  name: 'boundary',
  renderHTML() {
    return ['span', {}, 0];
  },
});

export const articleExtensions = (compact: boolean) => [
  StarterKit.configure({
    blockquote: false,
    bold: false,
    bulletList: { HTMLAttributes: { class: 'list-disc pl-400' } },
    code: false,
    codeBlock: false,
    document: false,
    hardBreak: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    link: false,
    listItem: false,
    orderedList: { HTMLAttributes: { class: 'list-decimal pl-400' } },
    paragraph: { HTMLAttributes: { class: 'my-100' } },
    strike: false,
    trailingNode: false,
    underline: false,
  }),
  Node.create({ content: compact ? 'paragraph' : 'block+', name: 'doc', topNode: true }),
  Heading.extend({
    addKeyboardShortcuts() {
      return {};
    },
    content: 'text*',
    marks: '',
    renderHTML({ node }) {
      const level = Option.getOrThrow(Schema.decodeUnknownOption(Schema.Literals([2, 3, 4]))(node.attrs['level']));
      const sizes = { 2: 'text-2xl', 3: 'text-xl', 4: 'text-lg' };
      return [`h${level}`, { class: `my-200 font-bold ${sizes[level]}` }, 0];
    },
  }).configure({ levels: [2, 3, 4] }),
  ListItem.extend({ content: 'paragraph' }),
  Bold.extend({ excludes: 'bold italic' }),
  Italic.extend({ excludes: 'bold italic' }),
  Link.extend({
    addPasteRules() {
      return [];
    },
    excludes: 'bold italic link',
  }).configure({
    autolink: false,
    HTMLAttributes: { class: 'underline' },
    isAllowedUri: (value) => externalUrl(value) !== null,
    linkOnPaste: false,
    openOnClick: false,
  }),
  ...(compact ? [] : tableExtensions),
  identity,
  boundary,
  card,
  mediaPlacement,
  reference,
];
