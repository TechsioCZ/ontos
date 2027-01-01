import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getBrand } from "@/brand";

import { AuthPageLink, LoginForm } from "@/components/auth-form";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { readRequestAccount } from "@/ontos/account";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { storePath } from "@/ontos/market-href";
import { returnAddress, withReturn } from "@/ontos/return-address";

export const generateMetadata = async (): Promise<Metadata> => {
  const { auth } = await getDictionary();
  return { title: auth.loginTitle };
};

/** The login form, or straight to the page the visitor wanted when they are signed in already. */
const LoginPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) => {
  const [{ auth: copy }, query, account] = await Promise.all([
    getDictionary(),
    searchParams,
    readRequestAccount().catch(() => null),
  ]);
  const returnTo = returnAddress(query.returnTo, storePath);
  if (account !== null) {
    redirect(await marketHref(returnTo ?? "/muj-ucet"));
  }
  return (
    <StorefrontWideShell>
      <section className="sf-auth-page">
        <div className="sf-auth-card">
          <header>
            <h1>{copy.loginHeading}</h1>
            <p>{copy.welcomeBack(getBrand().name)}</p>
          </header>
          <LoginForm returnTo={returnTo} />
          <p>
            <AuthPageLink href={withReturn("/zapomenute-heslo", returnTo)}>
              {copy.forgotPassword}
            </AuthPageLink>
          </p>
          <div className="sf-auth-divider">
            <span>{copy.or}</span>
          </div>
          <p>
            {copy.noAccount}{" "}
            <AuthPageLink href={withReturn("/registrace", returnTo)}>
              {copy.createAccountLink}
            </AuthPageLink>
          </p>
        </div>
      </section>
    </StorefrontWideShell>
  );
};

export default LoginPage;
