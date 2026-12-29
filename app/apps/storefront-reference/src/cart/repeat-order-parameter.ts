import { constUndefined, constVoid } from 'effect/Function';
import { useSyncExternalStore } from 'react';

/** The query parameter by which an order history (#336) offers the Order a customer asked to repeat. */
export const REPEAT_ORDER_PARAMETER = 'repeat';

/** An address does not change under the page without a navigation, which remounts it: there is nothing to subscribe to. */
const subscribe = () => constVoid;

const orderOfAddress = (): string | undefined => {
  const named = new URLSearchParams(globalThis.location.search).get(REPEAT_ORDER_PARAMETER)?.trim();
  return named === undefined || named === '' ? undefined : named;
};

/** The Order the page was opened for, read from its address in the browser; none for the server's own render. */
export const useRepeatOrderParameter = (): string | undefined =>
  useSyncExternalStore(subscribe, orderOfAddress, constUndefined);
