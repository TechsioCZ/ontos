import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "@rstest/core";
import { LoginForm, RegistrationForm } from "@/components/auth-form";
import { cs } from "@/i18n/cs";
import { browserAt, serveHttp } from "../support/http";
import { NextRouter } from "../support/router";

it.each([
  { Component: LoginForm, message: cs.auth.loginNotConfirmed, status: 200 },
  { Component: RegistrationForm, message: cs.auth.registrationNotAccepted, status: 200 },
  { Component: LoginForm, message: cs.auth.accountUnavailable, status: 503 },
  { Component: RegistrationForm, message: cs.auth.accountUnavailable, status: 503 },
])(
  "localizes malformed account response ($status, $message)",
  async ({ Component, message, status }) => {
    const previousUrl = window.location.href;
    const network = await serveHttp(() => Response.json(null, { status }));
    browserAt(network.origin);
    try {
      const { container } = render(
        <NextRouter>
          <Component />
        </NextRouter>,
      );
      const form = container.querySelector("form");
      if (form === null) {
        throw new Error("Missing account form");
      }
      fireEvent.submit(form);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(message);
      expect(screen.getByRole("button").hasAttribute("disabled")).toBe(false);
      await network.idle();
      expect(network.requests).toHaveLength(1);
    } finally {
      cleanup();
      browserAt(previousUrl);
      await network.close();
    }
  },
);
