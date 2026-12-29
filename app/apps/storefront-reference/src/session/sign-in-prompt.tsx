import { LinkButton } from '@techsio/ui-kit/atoms/link-button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';

import { labelsOf } from '../storefront/labels.ts';
import { useHydrated } from '../storefront/use-hydrated.ts';
import { SIGN_IN_ADDRESS, signInAddress } from './return-path.ts';

/**
 * What a page says when the owner refused a request for want of a customer (or for an ended session): the way to sign in,
 * which brings the visitor back to this very page, so what they were doing is not lost. The page they are on is known only
 * in a browser; a server's rendering links to the plain sign-in page.
 */
export const SignInPrompt = ({ expired, language }: { readonly expired: boolean; readonly language: string }) => {
  const words = labelsOf(language).session.prompt;
  const hydrated = useHydrated();
  const { location } = globalThis;
  const href = hydrated
    ? signInAddress(`${location.pathname}${location.search}`, expired ? 'expired' : undefined)
    : SIGN_IN_ADDRESS;
  return (
    <div>
      <StatusText status="warning">{expired ? words.expired : words.required}</StatusText>
      <LinkButton href={href}>{words.action}</LinkButton>
    </div>
  );
};
