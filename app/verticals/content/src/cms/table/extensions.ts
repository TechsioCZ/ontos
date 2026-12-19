import type { Node } from '@tiptap/pm/model';
import { Option, Schema } from 'effect';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Plugin } from '@tiptap/pm/state';
import { freshId } from '../article-body.ts';

const validTable = (table: Node) =>
  table.type.name !== 'table' ||
  (table.childCount <= 100 &&
    table.content.content.every(
      (row, index) =>
        row.childCount <= 12 &&
        row.content.content.every(
          (item) =>
            item.attrs['colspan'] === 1 &&
            item.attrs['rowspan'] === 1 &&
            item.type.name === (index === 0 ? row.firstChild?.type.name : 'tableCell'),
        ),
    ));

const keyOf = Schema.decodeUnknownOption(Schema.String);
// A newly inserted row has no keys. Recover column identity from any surviving row.
const columnKeys = (table: Node) =>
  table.firstChild?.content.content.map((_, index) => {
    for (const row of table.content.content) {
      const key = keyOf(row.maybeChild(index)?.attrs['columnKey']);
      if (Option.isSome(key)) {
        return key.value;
      }
    }
    return freshId();
  }) ?? [];

const identities = () =>
  new Plugin({
    appendTransaction(transactions, _, state) {
      if (!transactions.some((transaction) => transaction.docChanged)) {
        return null;
      }
      const { tr } = state;
      state.doc.descendants((table, start) => {
        if (table.type.name === 'table') {
          const keys = columnKeys(table);
          table.descendants((item, offset, parent, index) => {
            const pos = start + offset + 1;
            if (item.type.name === 'tableRow') {
              if (item.attrs['rowId'] === null) {
                tr.setNodeAttribute(pos, 'rowId', freshId());
              }
              return true;
            }
            if (parent?.type.name === 'tableRow' && item.attrs['columnKey'] !== keys[index]) {
              tr.setNodeAttribute(pos, 'columnKey', keys[index]);
            }
            return false;
          });
        }
        return false;
      });
      return tr.docChanged ? tr : null;
    },
    filterTransaction({ doc, docChanged }) {
      return !docChanged || doc.content.content.every(validTable);
    },
  });

const cell = { content: 'paragraph' };
const attributes = { class: 'border border-border-primary p-100 min-w-20' };
export const tableExtensions = [
  Table.extend({
    addGlobalAttributes() {
      return [
        { attributes: { columnKey: { default: null, rendered: false } }, types: ['tableCell', 'tableHeader'] },
        { attributes: { rowId: { default: null, rendered: false } }, types: ['tableRow'] },
      ];
    },
    addProseMirrorPlugins() {
      return [...(this.parent?.() ?? []), identities()];
    },
  }).configure({ HTMLAttributes: { class: 'w-full border-collapse' }, resizable: false }),
  TableRow,
  TableCell.extend(cell).configure({ HTMLAttributes: attributes }),
  TableHeader.extend(cell).configure({
    HTMLAttributes: { class: `${attributes.class} font-bold bg-surface-secondary` },
  }),
];
