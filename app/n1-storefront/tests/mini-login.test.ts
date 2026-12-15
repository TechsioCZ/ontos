import { describe, expect, it } from "@rstest/core";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthContent, AuthView } from "../src/features/auth-view";
import { getDictionary } from "../src/i18n";

const dictionary = getDictionary("en");
describe("shared page and header login", () => {
  for (const locale of ["cs", "en"] as const) {
    for (const mode of ["login", "register"] as const) {
      it(`reserves the ${locale} ${mode} action label for a submission, not a session read`, () => {
        const copy = getDictionary(locale);
        for (const submitting of [false, true]) {
          const markup = renderToStaticMarkup(
            createElement(AuthContent, {
              controller: {
                edit: () => {},
                loaded: true,
                outcome: { state: "anonymous" },
                pending: true,
                refresh: () => {},
                run: () => {},
                submit: () => {},
                submitting,
              },
              dictionary: copy,
              locale,
              mode,
            }),
          );
          const button = /<button\b[^>]*type="submit"[^>]*>[\s\S]*?<\/button>/u.exec(markup)?.[0];
          const action = mode === "login" ? copy.auth.signIn : copy.auth.register;
          const working = mode === "login" ? copy.auth.signingIn : copy.auth.registering;
          expect(button).toContain(submitting ? working : action);
          expect(button).toContain("disabled");
          expect(markup).toContain('aria-busy="true"');
        }
      });
    }
  }

  for (const mode of ["login", "register"] as const) {
    it(`rejects incomplete email domains at the ${mode} field before submission`, () => {
      const markup = renderToStaticMarkup(
        createElement(AuthView, { dictionary, locale: "en", mode }),
      );
      const emailInput = /<input\b[^>]*\bname="email"[^>]*>/u.exec(markup)?.[0];
      const pattern = /\bpattern="(?<constraint>[^"]+)"/u.exec(emailInput ?? "")?.groups
        ?.constraint;
      expect(pattern).toBeDefined();
      if (pattern === undefined) {
        return;
      }
      const constraint = new RegExp(`^(?:${pattern})$`, "v");
      for (const address of ["a@b", "name@", "not-an-email", "name@bad domain.test"]) {
        expect(constraint.test(address)).toBe(false);
      }
      for (const address of ["a@b.cz", "shopper+demo@example.test", "name@sub.example.com"]) {
        expect(constraint.test(address)).toBe(true);
      }
    });
  }
  it("keeps callback verification a notice with the login form, never customer admission", () => {
    const markup = renderToStaticMarkup(
      createElement(AuthView, {
        dictionary,
        locale: "en",
        mode: "login",
        verification: "verified",
      }),
    );
    expect(markup).toContain(dictionary.auth.emailVerified);
    expect(markup).toContain('action="/api/account/login"');
    expect(markup).not.toContain(dictionary.auth.admitted);
  });
});
