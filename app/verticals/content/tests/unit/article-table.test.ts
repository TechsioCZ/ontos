// @rstest-environment happy-dom
import { ContentDocumentSchema } from '@app/content-contracts/document';
import { Editor } from '@tiptap/core';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { fullDocument, words } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { contentBlocks, editorDocument } from '../../src/cms/article-body.ts';
import { articleExtensions } from '../../src/cms/article-extensions.ts';

const decode = Schema.decodeUnknownSync(ContentDocumentSchema);
describe('article tables', () => {
  it('inserts a headerless grid and rejects merged cells', () => {
    const editor = new Editor({ extensions: articleExtensions(false) });
    editor.commands.insertTable({ cols: 2, rows: 2, withHeaderRow: false });
    editor.commands.insertContent('Šířka');
    const before = contentBlocks(editor.getJSON());
    expect(before[0]?.type).toBe('comparisonTable');
    expect(before[0]).not.toHaveProperty('firstRowIsHeader');
    editor.commands.setCellAttribute('colspan', 2);
    expect(contentBlocks(editor.getJSON())).toEqual(before);
    editor.destroy();
  });
  it('keeps rich headers, sparse cells, units and identities through structural edits', () => {
    const source = decode({
      ...fullDocument(),
      blocks: [
        {
          blockId: 'sizes',
          columns: [{ key: 'a' }, { key: 'b', unit: 'mm' }],
          firstRowIsHeader: true,
          rows: [
            {
              cells: {
                a: [
                  { ...words('Průměr'), emphasis: 'strong' },
                  words(' '),
                  { link: { target: { type: 'external', url: 'https://example.org/' }, text: 'Detail' }, type: 'link' },
                ],
              },
              rowId: 'head',
            },
            { cells: { b: [{ ...words('20'), emphasis: 'emphasis' }] }, rowId: 'body' },
          ],
          type: 'comparisonTable',
        },
      ],
    });
    const editor = new Editor({ content: editorDocument(source.blocks), extensions: articleExtensions(false) });
    const read = () => decode({ ...source, blocks: contentBlocks(editor.getJSON()) }).blocks;
    expect(read()).toEqual(source.blocks);
    editor.commands.toggleHeaderRow();
    expect(read()[0]).not.toHaveProperty('firstRowIsHeader');
    editor.commands.toggleHeaderRow();
    editor.commands.addColumnAfter();
    editor.commands.addRowAfter();
    const edited = read();
    expect(edited[0]).toMatchObject({
      columns: [{ key: 'a' }, {}, { key: 'b', unit: 'mm' }],
      rows: [{ rowId: 'head' }, {}, { rowId: 'body' }],
    });
    editor.commands.insertContent('X');
    expect(read()[0]).toMatchObject({ columns: edited[0]?.type === 'comparisonTable' ? edited[0].columns : [] });
    editor.destroy();
  });
});
