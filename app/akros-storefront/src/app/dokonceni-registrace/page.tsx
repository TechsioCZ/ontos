import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { EnrollmentProgress } from "@/components/enrollment-progress";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { readRequestAccount } from "@/ontos/account";
import { getDictionary, marketHref } from "@/ontos/active-market";
import { storePath } from "@/ontos/market-href";
import { returnAddress } from "@/ontos/return-address";

export const generateMetadata = async (): Promise<Metadata> => {
  const { auth } = await getDictionary();
  return { title: auth.enrollment.title };
};

/**
 * Sign-in lands here. A customer Commerce already admits goes straight on to the page they wanted, or the account;
 * anyone else (an enrollment still in progress, or an admission that cannot be read now) gets the progress checks, which
 * recheck and redirect themselves.
 */
const EnrollmentProgressPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) => {
  const query = await searchParams;
  const returnTo = returnAddress(query.returnTo, storePath);
  const account = await readRequestAccount().catch(() => null);
  if (account !== null) {
    redirect(await marketHref(returnTo ?? "/muj-ucet"));
  }
  const { auth } = await getDictionary();
  const copy = auth.enrollment;
  return (
    <StorefrontWideShell>
      <section className="sf-auth-page">
        <div className="sf-auth-card">
          <header>
            <h1>{copy.title}</h1>
            <p>{copy.subtitle}</p>
          </header>
          <EnrollmentProgress returnTo={returnTo} />
        </div>
      </section>
    </StorefrontWideShell>
  );
};

export default EnrollmentProgressPage;
