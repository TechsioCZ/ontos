import { describe, expect, it } from "@rstest/core";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthContent } from "../src/features/auth-view";
import { getDictionary } from "../src/i18n";
import type { PortalOutcome } from "../src/ontos/portal";

const renderFeedback = (
  outcome: PortalOutcome,
  locale: string,
  mode: "login" | "register" = "register",
  verification?: string,
) =>
  renderToStaticMarkup(
    <AuthContent
      controller={{
        edit: () => {},
        loaded: true,
        outcome,
        pending: false,
        refresh: () => {},
        run: () => {},
        submit: () => {},
        submitting: false,
      }}
      dictionary={getDictionary(locale)}
      locale={locale}
      mode={mode}
      verification={verification}
    />,
  );

describe("owner auth feedback presentation", () => {
  it.each([
    ["cs", "Registraci se nepodařilo dokončit.", "Pokud už máte účet"],
    ["en", "We could not complete registration.", "If you already have an account"],
  ])("offers account recovery after a registration refusal in %s", (locale, title, guidance) => {
    const registration = renderFeedback({ state: "refused" }, locale);
    const login = renderFeedback({ state: "refused" }, locale, "login");
    const { auth } = getDictionary(locale);

    expect(registration).toContain(title);
    expect(registration).toContain(guidance);
    expect(registration).toContain(`href="/${locale}/prihlaseni"`);
    expect(registration).not.toContain(auth.refused);
    expect(login).toContain(auth.refused);
  });

  it.each(["cs", "en"])(
    "marks confirmed refusal and unavailability as general errors in %s",
    (locale) => {
      for (const state of ["refused", "unavailable"] as const) {
        const html = renderFeedback({ state }, locale);
        const { auth } = getDictionary(locale);
        expect(html).toContain(state === "refused" ? auth.registrationRefused : auth.unavailable);
        expect(html).toContain('data-status="error"');
        expect(html).toContain('aria-atomic="true"');
        expect(html.match(/role="alert"/gu)).toHaveLength(1);
        expect(html).not.toContain('aria-invalid="true"');
        expect(html.indexOf('type="submit"')).toBeLessThan(html.indexOf('role="alert"'));
        expect(html.indexOf('role="alert"')).toBeLessThan(
          html.indexOf(`href="/${locale}/prihlaseni"`),
        );
      }
    },
  );
  it.each(["cs", "en"])(
    "does not call uncertain or verification-pending registration a failure in %s",
    (locale) => {
      const { auth } = getDictionary(locale);
      const unconfirmed = renderFeedback({ state: "unconfirmed" }, locale);
      expect(unconfirmed).toContain(auth.registrationUnconfirmed);
      expect(unconfirmed).toContain(auth.checkSession);

      for (const state of ["unconfirmed", "verification-required"] as const) {
        const html = renderFeedback({ state }, locale);
        expect(html).not.toContain('data-status="error"');
        expect(html).toContain('aria-live="polite"');
        expect(html).not.toContain('role="alert"');
        expect(html).not.toContain('name="password"');
      }
    },
  );

  it.each(["cs", "en"])(
    "keeps the confirmation and the profile action after admission in %s",
    (locale) => {
      const customer = {
        email: "customer@example.test",
        name: "Test customer",
        state: "admitted",
      } as const;
      const html = renderFeedback(customer, locale, "login", "verified");
      const { auth } = getDictionary(locale);

      expect(html).toContain(auth.emailVerifiedAdmitted);
      expect(html).toContain('data-status="success"');
      expect(html).toContain(`href="/${locale}/ucet"`);
      expect(html).not.toContain(customer.email);
      expect(html).not.toContain(auth.signOut);
    },
  );

  it.each(["cs", "en"])(
    "offers a status check when verification is unconfirmed in %s",
    (locale) => {
      const html = renderFeedback({ state: "unconfirmed" }, locale, "login", "unconfirmed");
      const { auth } = getDictionary(locale);

      expect(html).toContain(auth.emailVerificationUnconfirmed);
      expect(html).toContain(auth.checkSession);
      expect(html).not.toContain(auth.emailVerified);
      expect(html).not.toContain("/api/enrollment");
    },
  );
  it.each(["cs", "en"])(
    "keeps verified email separate from an unconfirmed account in %s",
    (locale) => {
      const html = renderFeedback({ state: "unconfirmed" }, locale, "login", "verified");
      const { auth } = getDictionary(locale);

      expect(html).toContain(auth.emailVerifiedAccountUnconfirmed);
      expect(html).toContain(auth.checkSession);
      expect(html).not.toContain(auth.emailVerifiedAdmitted);
      expect(html).not.toContain(`href="/${locale}/ucet"`);
    },
  );
});
