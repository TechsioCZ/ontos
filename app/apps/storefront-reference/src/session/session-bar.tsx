import { Button } from '@techsio/ui-kit/atoms/button';
import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect } from 'effect';
import { useEffect, useState } from 'react';

import { useHydrated } from '../storefront/use-hydrated.ts';

import { labelsOf } from '../storefront/labels.ts';
import { SIGN_IN_ADDRESS, signInAddress } from './return-path.ts';
import { readSession, signOut } from './session-client.ts';
import { useSessionRuntime } from './session-runtime.ts';
import type { SignOutResult } from './session-client.ts';

/**
 * The account link of a storefront page (E29 #1998): `Sign in` for a visitor who holds no session, `Sign out` for one who
 * does. Before a script has run it is the plain link, so a page without one is still complete. Signing out reloads the
 * page (or does what the page asks), since what it showed (a price, a Cart) was the customer's; the sign-in link carries the page the visitor is on, so
 * they come back to it.
 */
const reloadPage = () => {
  globalThis.location.reload();
};

export const SessionBar = ({
  language,
  onSignedOut,
}: {
  readonly language: string;
  readonly onSignedOut?: () => void;
}) => {
  const words = labelsOf(language).session;
  const runtime = useSessionRuntime();
  const [signedIn, setSignedIn] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  const [pending, setPending] = useState(false);
  const hydrated = useHydrated();
  const href = hydrated
    ? signInAddress(`${globalThis.location.pathname}${globalThis.location.search}`)
    : SIGN_IN_ADDRESS;

  useEffect(() => {
    let current = true;
    runtime.runFork(
      Effect.tap(readSession(), (held) =>
        Effect.sync(() => {
          if (current) {
            setSignedIn(held);
          }
        }),
      ),
    );
    return () => {
      current = false;
    };
  }, [runtime]);

  const handleSignOut = () => {
    setPending(true);
    runtime.runFork(
      signOut().pipe(
        Effect.tap((result: SignOutResult) =>
          Effect.sync(() => {
            setPending(false);
            if (result === 'FAILED') {
              setNotice(words.signOutFailed);
              return;
            }
            setSignedIn(false);
            setNotice(result === 'SIGNED_OUT' ? words.signedOut : words.signOutNotConfirmed);
            (onSignedOut ?? reloadPage)();
          }),
        ),
      ),
    );
  };

  return (
    <nav aria-label={words.navLabel}>
      {signedIn ? (
        <Button disabled={pending} onClick={handleSignOut} type="button">
          {pending ? words.signingOut : words.signOutButton}
        </Button>
      ) : (
        <LinkButton href={href}>{words.signInLink}</LinkButton>
      )}
      {notice === undefined ? null : (
        <output>
          <StatusText>{notice}</StatusText>
        </output>
      )}
    </nav>
  );
};
