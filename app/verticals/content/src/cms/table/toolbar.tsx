import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';

export const tableButtons = (
  editor: Editor,
  button: (label: string, icon: ReactNode, action: () => boolean, active?: boolean, disabled?: boolean) => ReactNode,
): ReactNode => {
  const chain = () => editor.chain().focus();
  if (!editor.isActive('table')) {
    return button('Vložit tabulku', 'Vložit tabulku', () =>
      chain().insertTable({ cols: 3, rows: 3, withHeaderRow: true }).run(),
    );
  }
  return (
    <>
      {button('Přidat řádek', '+ Řádek', () => chain().addRowAfter().run())}
      {button('Odebrat řádek', '− Řádek', () => chain().deleteRow().run())}
      {button('Přidat sloupec', '+ Sloupec', () => chain().addColumnAfter().run())}
      {button('Odebrat sloupec', '− Sloupec', () => chain().deleteColumn().run())}
      {button('Záhlaví', 'Záhlaví', () => chain().toggleHeaderRow().run())}
      {button('Odebrat tabulku', 'Odebrat tabulku', () => chain().deleteTable().run())}
    </>
  );
};
