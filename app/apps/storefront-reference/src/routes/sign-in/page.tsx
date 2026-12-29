import { useSignInParameters } from '../../session/sign-in-parameters.ts';
import { SignInPage } from '../../session/sign-in-page.tsx';
import { useHydrated } from '../../storefront/use-hydrated.ts';

/**
 * The sign-in address of the storefront. A deployment lists `/sign-in` in its reserved paths, so the guard lets the
 * framework render it without asking the address authority; the page is a client island that reads only its own backend.
 */
const SignInRoute = () => {
  const parameters = useSignInParameters();
  return useHydrated() ? (
    <SignInPage
      language={globalThis.document.documentElement.lang || 'cs'}
      reason={parameters.reason}
      returnTo={parameters.returnTo}
    />
  ) : null;
};

export default SignInRoute;
