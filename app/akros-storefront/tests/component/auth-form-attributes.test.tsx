import { settleBrowser } from "../support/browser";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { Schema } from "effect";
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

const expectInput = (id: string, attributes: Record<string, string>) => {
  const input = document.querySelector<HTMLInputElement>(`input[id="${id}"]`);
  expect(input).toBeInstanceOf(HTMLInputElement);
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
  expect(first.form).not.toBeNull();
  expect(first.form).toBe(confirmation.form);
  expect(first.form?.querySelectorAll('input[autocomplete="new-password"]')).toHaveLength(2);
  return first;
};

describe("password-manager form semantics with the published UI-kit", () => {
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
    expect(password.required).toBe(true);
    expect(
      expectInput("register-password-confirm", { name: "passwordConfirmation" }).required,
    ).toBe(true);
    expect(screen.getByRole("checkbox", { name: /Souhlasím/u }).getAttribute("name")).toBe(
      "privacyConsent",
    );
    expect(screen.queryByRole("checkbox", { name: /newsletter/u })).toBeNull();
    expect(screen.getByRole("button", { name: "Vytvořit účet" }).getAttribute("type")).toBe(
      "submit",
    );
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
    expect(screen.getByRole("checkbox", { name: "Zapamatovat si mě" }).getAttribute("name")).toBe(
      "rememberMe",
    );
  });

  it("retries the same registration after a temporary failure and gives corrected details a new request ID", async () => {
    let responses = 0;
    const network = await serveHttp(() => {
      responses += 1;
      if (responses === 1) {
        return Response.json({ message: "Zkuste to znovu." }, { status: 503 });
      }
      if (responses === 2) {
        return Response.json({ message: "Zkontrolujte údaje." }, { status: 403 });
      }
      return Response.json({ outcome: "ENROLLMENT_STARTED" }, { status: 202 });
    });
    browserAt(`${network.origin}/registrace`);
    try {
      renderStorefront(<RegistrationForm />);
      const email = expectInput("register-email", { name: "email" });
      const { form } = email;
      if (!form) {
        throw new Error("Missing registration form");
      }
      fireEvent.change(email, { target: { value: "customer@example.test" } });
      fireEvent.change(expectInput("register-first-name", { name: "firstName" }), {
        target: { value: "Jana" },
      });
      fireEvent.change(expectInput("register-last-name", { name: "lastName" }), {
        target: { value: "Nová" },
      });
      const phone = expectInput("register-phone", { name: "phone" });
      fireEvent.change(phone, { target: { value: "777111222" } });
      for (const id of ["register-password", "register-password-confirm"]) {
        fireEvent.change(expectInput(id, { type: "password" }), {
          target: { value: "synthetic-password-for-test" },
        });
      }
      fireEvent.click(screen.getByRole("checkbox", { name: /Souhlasím/u }));

      fireEvent.submit(form);
      await screen.findByText("Zkuste to znovu.");
      fireEvent.submit(form);
      await screen.findByText("Zkontrolujte údaje.");
      fireEvent.change(phone, { target: { value: "777111333" } });
      fireEvent.submit(form);
      await screen.findByText(/Registrace byla přijata/u);

      expect(network.requests).toHaveLength(3);
      const decodeRequest = Schema.decodeUnknownSync(
        Schema.Struct({ phone: Schema.String, requestId: Schema.String }),
      );
      const [first, retry, corrected] = await Promise.all(
        network.requests.map(async (request) => decodeRequest(await request.json())),
      );
      expect(retry).toEqual(first);
      expect(corrected?.phone).toBe("777111333");
      expect(corrected?.requestId).not.toBe(first?.requestId);
    } finally {
      cleanup();
      await network.close();
    }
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
      await screen.findByText("Souhlasím se zasíláním novinek.");
      await settleBrowser();

      // The password change is its own block: its inputs are never part of the profile save.
      const passwordChange = document.querySelector("#zmena-hesla");
      expect(passwordChange?.closest("form")).toBeNull();
      expect(document.querySelector('form input[type="password"]')).toBeNull();
      expect(passwordChange?.textContent).toContain("Změna hesla se ukládá samostatně.");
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
