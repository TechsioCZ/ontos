import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "@rstest/core";
import { LoginForm, RegistrationForm } from "@/components/auth-form";
import { browserAt, serveHttp } from "../support/http";
import { NextRouter } from "../support/router";

it.each([
  { Component: LoginForm, status: 200 },
  { Component: RegistrationForm, status: 200 },
  { Component: LoginForm, status: 503 },
  { Component: RegistrationForm, status: 503 },
])("allows retry after malformed account response ($status)", async ({ Component, status }) => {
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
    await screen.findByRole("alert");
    expect(form.querySelector('button[type="submit"]')).toHaveProperty("disabled", false);
    await network.idle();
    expect(network.requests).toHaveLength(1);
  } finally {
    cleanup();
    browserAt(previousUrl);
    await network.close();
  }
});
