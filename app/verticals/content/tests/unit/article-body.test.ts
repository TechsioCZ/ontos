// @rstest-environment happy-dom
import { DOMParser as EditorParser } from '@tiptap/pm/model';
import { ContentDocumentSchema } from '@app/content-contracts/document';
import { Editor, getSchema } from '@tiptap/core';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { fullDocument, words } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { contentBlocks, editorDocument, externalUrl, sanitizePaste } from '../../src/cms/article-body.ts';
import { articleExtensions } from '../../src/cms/article-extensions.ts';

import { draftFromDocument, documentFromDraft } from '../../src/cms/article-model.ts';

const schema = getSchema(articleExtensions(false));
describe('article editing', () => {
  it('round trips every block and typed target through the editor schema, including adjacent spans and attribution', () => {
    const source = fullDocument();
    const document = Schema.decodeUnknownSync(ContentDocumentSchema)({
      ...source,
      blocks: [
        ...source.blocks,
        {
          blockId: 'more',
          claimOrigin: 'Autor',
          spans: [
            words(' A '),
            words(' B '),
            { ...words('C'), emphasis: 'strong' },
            { ...words('D'), emphasis: 'emphasis' },
          ],
          type: 'paragraph',
        },
        { blockId: 'subtitle', level: 3, text: 'Podnadpis', type: 'heading' },
        { blockId: 'small', level: 4, text: 'Detail', type: 'heading' },
      ],
    });
    const doc = schema.nodeFromJSON(editorDocument(document.blocks));
    doc.check();
    const blocks = contentBlocks(doc.toJSON());
    expect(blocks).toEqual(document.blocks);
    expect(documentFromDraft(draftFromDocument({ ...document, blocks }))).toEqual(document);
  });
  it('replaces emphasis rather than combining it, and keeps the original identity after splitting', () => {
    const editor = new Editor({
      content: editorDocument([{ blockId: 'a', spans: [words('Text')], type: 'paragraph' }]),
      extensions: articleExtensions(false),
    });
    editor.chain().selectAll().toggleBold().toggleItalic().run();
    expect(contentBlocks(editor.getJSON())).toEqual([
      { blockId: 'a', spans: [{ emphasis: 'emphasis', text: 'Text', type: 'text' }], type: 'paragraph' },
    ]);
    editor.chain().setTextSelection(3).splitBlock().run();
    const blocks = contentBlocks(editor.getJSON());
    expect(blocks[0]?.blockId).toBe('a');
    expect(blocks[1]?.blockId).not.toBe('a');
    editor.commands.insertContent('!');
    expect(contentBlocks(editor.getJSON())[1]?.blockId).toBe(blocks[1]?.blockId);
    editor.destroy();
  });
  it('keeps existing ids and gives split or inserted blocks distinct ids', () => {
    const p = { attrs: { blockId: 'old' }, content: [{ text: 'Text', type: 'text' }], type: 'paragraph' };
    const blocks = contentBlocks({ content: [p, p, { content: p.content, type: 'paragraph' }], type: 'doc' });
    expect(blocks[0]?.blockId).toBe('old');
    expect(new Set(blocks.map((block) => block.blockId)).size).toBe(3);
  });
  it('keeps wording and supported formatting, never pasted behavior or unsafe links', () => {
    const container = new DOMParser().parseFromString(
      sanitizePaste(
        '<p class="x" onclick="bad()" style="color:red"><strong>Text</strong><script>bad()</script><style>p{}</style><a href="data:text/plain,example"> slovo</a><u>!</u></p><a href="https://Example.org">Web</a>',
      ),
      'text/html',
    );
    const pasted = EditorParser.fromSchema(schema).parse(container.body);
    expect(contentBlocks(pasted.toJSON()).flatMap((block) => (block.type === 'paragraph' ? block.spans : []))).toEqual([
      { emphasis: 'strong', text: 'Text', type: 'text' },
      words(' slovo!'),
      { link: { target: { type: 'external', url: 'https://example.org/' }, text: 'Web' }, type: 'link' },
    ]);
  });
  it('uses the contract URL policy including canonicalization', () => {
    expect(externalUrl('https://Example.org:443')).toBe('https://example.org/');
    for (const url of ['http://example.org/', 'https://127.0.0.1/', 'mailto:a@example.org', 'tel:+420123456789']) {
      expect(externalUrl(url)).toBe(url);
    }
    for (const url of ['/relative', 'data:text/plain,example', 'vbscript:msgbox(1)']) {
      expect(externalUrl(url)).toBeNull();
    }
  });
});
