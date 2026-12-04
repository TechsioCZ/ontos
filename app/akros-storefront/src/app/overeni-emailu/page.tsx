import type { Metadata } from "next";
import StoreLink from "@/components/store-link";
import { VerificationResendForm } from "@/components/verification-resend-form";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { auth } = await getDictionary();
  return {
    referrer: "no-referrer",
    robots: { follow: false, index: false },
    title: auth.verification.title,
  };
};

const EmailVerificationPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ stav?: string | string[] }>;
}) => {
  const [{ stav }, { auth }] = await Promise.all([searchParams, getDictionary()]);
  const copy = auth.verification;
  const verified = stav === "overeno";
  let message = copy.invalid;
  if (verified) {
    message = copy.verified;
  } else if (stav === "nedostupne") {
    message = copy.unavailable;
  } else if (stav === "limit") {
    message = copy.limit;
  } else if (stav === "podpora") {
    message = copy.support;
  }
  return (
    <StorefrontWideShell>
      <section className="sf-auth-page">
        <div className="sf-auth-card">
          <h1>{verified ? copy.verifiedHeading : copy.notVerifiedHeading}</h1>
          <p>
            <output>{message}</output>
          </p>
          <p>
            <StoreLink href="/prihlaseni">{copy.goToLogin}</StoreLink>
          </p>
          {!verified && <VerificationResendForm />}
          {!verified && (
            <p>
              <StoreLink href="/kontakty">{copy.contactSupport}</StoreLink>
            </p>
          )}
        </div>
      </section>
    </StorefrontWideShell>
  );
};

export default EmailVerificationPage;
