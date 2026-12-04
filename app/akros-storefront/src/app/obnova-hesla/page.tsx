import type { Metadata } from "next";
import { cookies } from "next/headers";

import { AuthPageLink } from "@/components/auth-form";
import { PasswordResetForm } from "@/components/password-reset-form";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { getDictionary } from "@/ontos/active-market";
import { passwordResetCookieName } from "@/ontos/account";

export const dynamic = "force-dynamic";

export const generateMetadata = async (): Promise<Metadata> => {
  const { auth } = await getDictionary();
  return {
    robots: { follow: false, index: false },
    title: auth.passwordResetTitle,
  };
};

const PasswordResetPage = async () => {
  const { auth: copy } = await getDictionary();
  const cookieStore = await cookies();
  const hasLink = cookieStore.has(passwordResetCookieName);
  return (
    <StorefrontWideShell>
      <section className="sf-auth-page">
        <div className="sf-auth-card">
          <header>
            <h1>{copy.passwordResetHeading}</h1>
            {hasLink ? <p>{copy.passwordResetIntro}</p> : <p>{copy.passwordResetLinkMissing}</p>}
          </header>
          {hasLink ? (
            <PasswordResetForm />
          ) : (
            <p>
              <AuthPageLink href="/zapomenute-heslo">{copy.requestNewResetLink}</AuthPageLink>
            </p>
          )}
        </div>
      </section>
    </StorefrontWideShell>
  );
};

export default PasswordResetPage;
