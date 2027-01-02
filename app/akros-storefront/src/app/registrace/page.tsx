import type { Metadata } from "next";

import { akrosRegistrationIntro } from "@/brand/akros-copy";
import { getBrandId } from "@/brand/market-policy";
import { AuthPageLink, RegistrationForm } from "@/components/auth-form";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { getDictionary } from "@/ontos/active-market";
import { storePath } from "@/ontos/market-href";
import { returnAddress, withReturn } from "@/ontos/return-address";

export const generateMetadata = async (): Promise<Metadata> => {
  const { auth } = await getDictionary();
  return { title: auth.registrationTitle };
};

const RegistrationPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ returnTo?: string | string[] }>;
}) => {
  const [{ auth: copy }, query] = await Promise.all([getDictionary(), searchParams]);
  const returnTo = returnAddress(query.returnTo, storePath);
  const benefits = [
    copy.benefits.orders,
    copy.benefits.faster,
    copy.benefits.discounts,
    copy.benefits.wishlist,
  ];
  return (
    <StorefrontWideShell>
      <section className="sf-registration-page">
        <div className="sf-registration-card">
          <header>
            <h1>{copy.registrationHeading}</h1>
            <p>{getBrandId() === "akros" ? akrosRegistrationIntro : copy.registrationIntro}</p>
          </header>
          <RegistrationForm />
          <p>
            {copy.alreadyRegistered}{" "}
            <AuthPageLink href={withReturn("/prihlaseni", returnTo)}>{copy.loginLink}</AuthPageLink>
          </p>
        </div>
        <aside className="sf-benefit-card">
          <h2>{copy.benefitsTitle}</h2>
          <ul>
            {benefits.map(({ text, title }) => (
              <li key={title}>
                <strong>{title}</strong>
                <span>{text}</span>
              </li>
            ))}
          </ul>
        </aside>
      </section>
    </StorefrontWideShell>
  );
};

export default RegistrationPage;
