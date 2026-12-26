import { constVoid } from 'effect/Function';
import { useSyncExternalStore } from 'react';

/** An address does not change under the page without a navigation, which remounts it: there is nothing to subscribe to. */
const subscribe = () => constVoid;

/** What the sign-in page was opened with: where to return to, and why it was asked for. Both are read, never trusted. */
export interface SignInParameters {
  readonly reason: string | null;
  readonly returnTo: string | null;
}

/** The parameters of the page's address, read in the browser; none for the server's own render. */
export const useSignInParameters = (): SignInParameters => {
  const search = useSyncExternalStore(
    subscribe,
    () => globalThis.location.search,
    () => '',
  );
  const query = new URLSearchParams(search);
  return { reason: query.get('reason'), returnTo: query.get('return') };
};
