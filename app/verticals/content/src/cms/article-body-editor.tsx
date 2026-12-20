import { useModernI18n } from '@modern-js/plugin-i18n/runtime/consumer';
import { editorKey } from './article-copy.ts';
import { MediaDialog } from './media/media-dialog.tsx';
import { placementNode } from './media/placement.ts';
import { tableButtons } from './table/toolbar.tsx';
import { FormInput } from '@app/admin-ui/form-controls';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Tooltip } from '@techsio/ui-kit/atoms/tooltip';
import { useId, useState } from 'react';
import { Option, Schema } from 'effect';
import type { ContentBlock } from '@app/content-contracts/document/block';
import { EditorContent, useEditor } from '@tiptap/react';
import type { ReactNode } from 'react';
import { contentBlocks, editorDocument, externalUrl, freshId, sanitizePaste } from './article-body.ts';
import { articleExtensions } from './article-extensions.ts';

const button = (title: string, icon: ReactNode, click: () => boolean, active = false, disabled = false) => (
  <Tooltip content={title} key={title}>
    <Button
      appearance={active ? 'outline' : 'ghost'}
      aria-label={title}
      aria-pressed={active}
      disabled={disabled}
      onClick={() => {
        click();
      }}
      onMouseDown={(event) => event.preventDefault()}
      severity={active ? 'primary' : 'secondary'}
      size="sm"
      type="button"
    >
      {icon}
    </Button>
  </Tooltip>
);
interface Props {
  readonly blocks: readonly ContentBlock[];
  readonly compact?: boolean;
  readonly label: string;
  readonly onChange: (blocks: readonly ContentBlock[]) => void;
}
export const ArticleBodyEditor = ({ blocks, compact = false, label, onChange }: Props) => {
  const { t } = useModernI18n();
  const id = useId();
  const images = blocks.filter((block) => block.type === 'mediaPlacement');
  const [mediaOpen, setMediaOpen] = useState(false);
  const [address, setAddress] = useState<string | null>(null);
  const editor = useEditor({
    content: editorDocument(blocks),
    editorProps: {
      attributes: {
        'aria-label': label,
        class: compact ? 'min-h-20 p-200' : 'min-h-64 p-200 break-words leading-relaxed',
        role: 'textbox',
      },
      transformPastedHTML: sanitizePaste,
    },
    enableInputRules: false,
    enablePasteRules: false,
    extensions: articleExtensions(compact),
    immediatelyRender: false,
    onUpdate: ({ editor: active }) => onChange(contentBlocks(active.getJSON())),
    shouldRerenderOnTransaction: true,
  });
  if (editor === null) {
    return null;
  }
  const link = () => {
    setAddress(
      Option.getOrElse(
        Schema.decodeUnknownOption(Schema.String)(editor.getAttributes('link')['href']),
        () => 'https://',
      ),
    );
    return true;
  };
  const href = externalUrl(address?.trim());
  const applyLink = () => {
    const chain = editor.chain().focus().extendMarkRange('link');
    if (href === null) {
      chain.unsetLink().run();
    } else if (editor.state.selection.empty && !editor.isActive('link')) {
      chain.insertContent({ marks: [{ attrs: { href }, type: 'link' }], text: href, type: 'text' }).run();
    } else {
      chain.setLink({ href }).run();
    }
    setAddress(null);
  };
  const { from, to } = editor.state.selection;
  let containsReference = false;
  editor.state.doc.nodesBetween(from, to, (node) => {
    if (node.isTextblock && node.content.content.some((child) => child.type === editor.schema.nodes['reference'])) {
      containsReference = true;
    }
  });
  const heading = editor.isActive('heading');
  return (
    <div className="flex flex-col gap-100">
      {compact && <strong>{label}</strong>}
      <div className="rounded-md border border-border-primary">
        <div
          aria-label={`Formátování: ${label}`}
          className="flex flex-wrap items-center gap-50 border-b border-border-primary p-100 text-sm"
          role="toolbar"
        >
          {!compact && (
            <>
              {button(
                'Odstavec',
                '¶ Odstavec',
                () => editor.chain().focus().clearNodes().run(),
                editor.isActive('paragraph') && !editor.isActive('listItem'),
              )}
              {([2, 3, 4] as const).map((level) =>
                button(
                  `Nadpis H${level}`,
                  `H${level}`,
                  () => editor.chain().focus().toggleHeading({ level }).run(),
                  editor.isActive('heading', { level }),
                  containsReference || !editor.can().toggleHeading({ level }),
                ),
              )}
            </>
          )}
          {button(
            'Tučně',
            <b>B</b>,
            () => editor.chain().focus().unsetItalic().toggleBold().run(),
            editor.isActive('bold'),
            heading,
          )}
          {button(
            'Kurzíva',
            <i>I</i>,
            () => editor.chain().focus().unsetBold().toggleItalic().run(),
            editor.isActive('italic'),
            heading,
          )}
          {!compact && (
            <>
              {button(
                'Odrážky',
                '• ☰',
                () => editor.chain().focus().toggleBulletList().run(),
                editor.isActive('bulletList'),
              )}
              {button(
                'Číslovaný postup',
                '1. ☰',
                () => editor.chain().focus().toggleOrderedList().run(),
                editor.isActive('orderedList'),
              )}
            </>
          )}
          {!compact &&
            button('Obrázek', 'Obrázek', () => {
              setMediaOpen(true);
              return true;
            })}
          {!compact && tableButtons(editor, button)}
          {button('Odkaz', '↗ Odkaz', link, editor.isActive('link'), heading)}
          {button('Zpět', '↶', () => editor.chain().focus().undo().run(), false, !editor.can().undo())}
          {button('Znovu', '↷', () => editor.chain().focus().redo().run(), false, !editor.can().redo())}
        </div>
        {address !== null && (
          <div className="flex flex-wrap items-end gap-100 p-100">
            <FormInput
              helpText={
                href === null && address !== '' ? 'Zadejte platný odkaz (http://, https://, mailto: nebo tel:).' : ''
              }
              id={id}
              label={t(editorKey('fields.linkAddress'))}
              onChange={(event) => setAddress(event.target.value)}
              value={address}
            />
            <Button disabled={href === null && address !== ''} onClick={applyLink} size="sm" type="button">
              {address === '' ? 'Odstranit odkaz' : 'Použít'}
            </Button>
            <Button appearance="ghost" onClick={() => setAddress(null)} size="sm" type="button">
              Zrušit
            </Button>
          </div>
        )}
        {mediaOpen && (
          <MediaDialog
            existing={images}
            onApply={(block) => {
              editor
                .chain()
                .focus()
                .insertContent(placementNode({ ...block, blockId: freshId() }))
                .run();
              setMediaOpen(false);
            }}
            onClose={() => setMediaOpen(false)}
          />
        )}
        <EditorContent editor={editor} />
      </div>
    </div>
  );
};
