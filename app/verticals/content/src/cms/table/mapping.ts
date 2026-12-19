import type { ContentBlock } from '@app/content-contracts/document/block';
import type { Spans } from '@app/content-contracts/document/inline';
import type { JSONContent } from '@tiptap/core';
import { Option, Record, Schema } from 'effect';

type Table = Extract<ContentBlock, { type: 'comparisonTable' }>;

export const tableContent = (table: Table, inline: (spans: Spans) => JSONContent[]): JSONContent[] =>
  table.rows.map((row, index) => ({
    attrs: { rowId: row.rowId },
    content: table.columns.map(({ key }) => ({
      attrs: { columnKey: key },
      content: [{ content: inline(row.cells[key] ?? []), type: 'paragraph' }],
      type: index === 0 && table.firstRowIsHeader === true ? 'tableHeader' : 'tableCell',
    })),
    type: 'tableRow',
  }));

const string = Schema.decodeUnknownOption(Schema.String);
export const readTable = (
  node: JSONContent,
  source: ContentBlock | null,
  readInline: (node: JSONContent) => Spans,
  freshId: () => string,
) => {
  const original = source?.type === 'comparisonTable' ? source : undefined;
  const rows = node.content ?? [];
  const first = rows[0]?.content ?? [];
  const columns = first.map((item) => {
    const key = Option.getOrElse(string(item.attrs?.['columnKey']), freshId);
    return original?.columns.find((column) => column.key === key) ?? { key };
  });
  return {
    ...Record.getSomes({ caption: Option.fromNullishOr(original?.caption) }),
    columns,
    ...Record.getSomes({
      firstRowIsHeader: first[0]?.type === 'tableHeader' ? Option.some(true as const) : Option.none(),
    }),
    rows: rows.map((row) => {
      const rowId = Option.getOrElse(string(row.attrs?.['rowId']), freshId);
      const cells: Record<string, Spans> = {};
      for (const [index, { key }] of columns.entries()) {
        const spans = readInline(row.content?.[index]?.content?.[0] ?? {});
        if (spans.length > 0) {
          cells[key] = spans;
        }
      }
      return { ...original?.rows.find((previous) => previous.rowId === rowId), cells, rowId };
    }),
    type: 'comparisonTable' as const,
  };
};
