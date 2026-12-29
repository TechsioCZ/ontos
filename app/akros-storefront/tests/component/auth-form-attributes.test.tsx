import { settleBrowser } from "../support/browser";
import { cleanup, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { VerificationResendForm } from "@/components/verification-resend-form";
import { afterEach, describe, expect, it } from "@rstest/core";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";

import { LoginForm, RegistrationForm } from "@/components/auth-form";
import { AccountProfilePage } from "@/features/account/account-profile-page";
import { CartProvider } from "@/features/cart/cart-provider";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront } from "../support/storefront";

// These markup tests never navigate. Fail if a form unexpectedly invokes the router.
const unexpectedNavigation = (): never => {
  throw new Error("Unexpected navigation");
};
const router = {
  back: unexpectedNavigation,
  bfcacheId: "auth-form-attributes",
  forward: unexpectedNavigation,
  hmrRefresh: unexpectedNavigation,
  prefetch: unexpectedNavigation,
  push: unexpectedNavigation,
  refresh: unexpectedNavigation,
  replace: unexpectedNavigation,
};

afterEach(cleanup);

const checkboxNamed = (name: string) => {
  const element = screen
    .getAllByRole("checkbox")
    .find((candidate) => candidate.getAttribute("name") === name);
  if (!element) {
    throw new Error(`Missing checkbox ${name}`);
  }
  return element;
};

const expectInput = (id: string, attributes: Record<string, string>) => {
  const input = document.querySelector<HTMLInputElement>(`input[id="${id}"]`);
  for (const [name, value] of Object.entries(attributes)) {
    expect(input?.getAttribute(name), `${id}: ${name}`).toBe(value);
  }
  if (!input) {
    throw new Error(`Missing input: ${id}`);
  }
  return input;
};

const expectForm = (input: HTMLInputElement, action: string) => {
  expect(input.form?.getAttribute("method")).toBe("post");
  expect(input.form?.getAttribute("action")).toBe(action);
};

const expectNewPasswords = (firstId: string, confirmationId: string) => {
  const attributes = {
    autocomplete: "new-password",
    minlength: "12",
    passwordrules: "minlength: 12;",
    type: "password",
  };
  const first = expectInput(firstId, { ...attributes, name: "password" });
  const confirmation = expectInput(confirmationId, {
    ...attributes,
    name: "passwordConfirmation",
  });
  expect(first.required).toBe(true);
  expect(confirmation.required).toBe(true);
  expect(first.form).toBe(confirmation.form);
  expect(first.form?.querySelectorAll('input[autocomplete="new-password"]')).toHaveLength(2);
  return first;
};

describe("password-manager form semantics with the published UI-kit", () => {
  it.each([LoginForm, RegistrationForm, VerificationResendForm])(
    "keeps the SSR credential and verification forms POST-only with a fixed same-origin action",
    (Component) => {
      const document = new DOMParser().parseFromString(
        renderToString(
          <AppRouterContext.Provider value={router}>
            <Component />
          </AppRouterContext.Provider>,
        ),
        "text/html",
      );
      const form = document.querySelector("form");
      expect(form?.getAttribute("method")).toBe("post");
      expect(form?.getAttribute("action")).toBe("/api/ontos/account");
    },
  );
  it("names registration fields and keeps both generated-password targets in one POST form", () => {
    renderStorefront(<RegistrationForm />);

    expectInput("register-first-name", {
      autocomplete: "given-name",
      name: "firstName",
      type: "text",
    });
    expectInput("register-last-name", {
      autocomplete: "family-name",
      name: "lastName",
      type: "text",
    });
    // WHATWG permits one field-name token: username identifies this email as the credential.
    expectInput("register-email", { autocomplete: "username", name: "email", type: "email" });
    expectInput("register-phone", { autocomplete: "tel", name: "phone", type: "tel" });
    const password = expectNewPasswords("register-password", "register-password-confirm");
    expectForm(password, "/api/ontos/account");
    expect(checkboxNamed("privacyConsent").hasAttribute("required")).toBe(true);
    expect(password.form?.querySelectorAll('button[type="submit"]')).toHaveLength(1);
  });

  it("identifies the login email as username and password as current-password", () => {
    renderStorefront(
      <AppRouterContext.Provider value={router}>
        <LoginForm />
      </AppRouterContext.Provider>,
    );

    const email = expectInput("login-email", {
      autocomplete: "username",
      name: "email",
      type: "email",
    });
    const password = expectInput("login-password", {
      autocomplete: "current-password",
      name: "password",
      type: "password",
    });
    expectForm(password, "/api/ontos/account");
    expect(email.form).toBe(password.form);
    expect(screen.getByRole("checkbox").getAttribute("name")).toBe("rememberMe");
  });

  it("shows the authenticated account and keeps the demo password change outside the profile form", async () => {
    const network = await serveHttp((request) => {
      if (
        request.method === "GET" &&
        new URL(request.url).pathname === "/api/ontos/account/consent"
      ) {
        return Response.json({
          consent: {
            decision: "ABSENT",
            notice: {
              language: "cs",
              noticeVersionId: "newsletter-v1",
              wording: "Souhlasím se zasíláním novinek.",
            },
            revision: 0,
          },
        });
      }
      return Response.json({ message: "Neočekávaný požadavek." }, { status: 404 });
    });
    browserAt(`${network.origin}/muj-ucet`);
    try {
      renderStorefront(
        <AppRouterContext.Provider value={router}>
          <PathnameContext.Provider value="/muj-ucet">
            <CartProvider storage={null}>
              <AccountProfilePage
                account={{
                  email: "customer@example.test",
                  id: "customer-1",
                  name: "Customer One",
                  partyId: "party-1",
                  tenantId: "tenant-1",
                }}
                profile={{
                  contactEmail: "customer@example.test",
                  displayName: "Customer One",
                  phone: "",
                  version: "a".repeat(64),
                }}
              />
            </CartProvider>
          </PathnameContext.Provider>
        </AppRouterContext.Provider>,
      );
      expect(
        expectInput("account-contact-email", { name: "contactEmail", type: "email" }).value,
      ).toBe("customer@example.test");
      await settleBrowser();

      // The password change is its own block: its inputs are never part of the profile save.
      const passwordChange = document.querySelector("#zmena-hesla");
      expect(passwordChange).not.toBeNull();
      expect(passwordChange?.closest("form")).toBeNull();
      expect(document.querySelector('form input[type="password"]')).toBeNull();
      const email = expectInput("account-email", {
        autocomplete: "username",
        name: "email",
        type: "email",
      });
      expect(email.value).toBe("customer@example.test");
      expect(email.readOnly).toBe(true);
    } finally {
      cleanup();
      await network.close();
    }
  });
});
