import type { Metadata } from "next";

import { AuthPageLink } from "@/components/auth-form";
import { PasswordRequestForm } from "@/components/password-reset-form";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { getDictionary } from "@/ontos/active-market";
import { storePath } from "@/ontos/market-href";
import { returnAddress, withReturn } from "@/ontos/return-address";

export const generateMetadata = async (): Promise<Metadata> => {
  const { auth } = await getDictionary();
  return {
    robots: { follow: false, index: false },
    title: auth.passwordRequestTitle,
  };
};

const PasswordRequestPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) => {
  const [{ auth: copy }, query] = await Promise.all([getDictionary(), searchParams]);
  const returnTo = returnAddress(query.returnTo, storePath);
  return (
    <StorefrontWideShell>
      <section className="sf-auth-page">
        <div className="sf-auth-card">
          <header>
            <h1>{copy.passwordRequestHeading}</h1>
            <p>{copy.passwordRequestIntro}</p>
          </header>
          <PasswordRequestForm />
          <p>
            <AuthPageLink href={withReturn("/prihlaseni", returnTo)}>
              {copy.backToLogin}
            </AuthPageLink>
          </p>
        </div>
      </section>
    </StorefrontWideShell>
  );
};

export default PasswordRequestPage;
