import { useState } from 'react';

/** A translation of one key with its values, as the vertical's i18n runtime answers it. */
type Translate = (...args: [key: string, values?: Readonly<Record<string, number | string>>]) => string;

/** Title of the open order; the edit form names the order it changes. */
export const orderDetailTitle = ({
  editing,
  number,
  t,
}: {
  readonly editing: boolean;
  readonly number: string;
  readonly t: Translate;
}) =>
  editing
    ? t('merchandise.pages.orders.detail.editTitle', { number })
    : t('merchandise.pages.orders.detail.title', { number });

/**
 * Editing belongs to one order. Opening another order (in the panel or on the page) starts in read mode.
 * Returns whether the order is being edited and a setter for that state.
 */
export const useOrderEditing = (orderId: string | undefined) => {
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = orderId !== undefined && editingId === orderId;
  const setEditing = (next: boolean) => {
    setEditingId(next && orderId !== undefined ? orderId : null);
  };
  return { editing, setEditing } as const;
};
