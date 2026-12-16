import { constVoid } from 'effect/Function';
import { useSyncExternalStore } from 'react';

const neverChanges = () => constVoid;

/**
 * False in the server's rendering and while a browser takes that page over, true once it has: what needs a script is not
 * offered before there is one.
 */
export const useHydrated = (): boolean =>
  useSyncExternalStore(
    neverChanges,
    () => true,
    () => false,
  );
