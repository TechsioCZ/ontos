import { randomUUID } from "node:crypto";
import { settleBrowser } from "../support/browser";
import {
  cleanup,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { browserAt, serveHttp } from "../support/http";
import { NextRouter, flightResponse } from "../support/router";
import { LoginForm, RegistrationForm } from "@/components/auth-form";
import { MarketProvider } from "@/ontos/market-context";
import { testMarket } from "../support/market-fixture";
import { publishHeaderSession } from "@/features/account/header-session";

const admissionReply = await flightResponse("signed in");
const credentialFixture = randomUUID();

const render = (children: ReactNode) => renderComponent(<NextRouter>{children}</NextRouter>);
let network: Awaited<ReturnType<typeof serveHttp>>;
let responses: (Response | Promise<Response>)[];
let arrived: ReturnType<typeof Promise.withResolvers<null>>;
let admission: Response;
let cartAdmission: Response;
beforeEach(async () => {
  responses = [];
  arrived = Promise.withResolvers<null>();
  admission = Response.json({ account: null, state: "enrollment" });
  cartAdmission = Response.json({}, { status: 401 });
  network = await serveHttp((request) => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/api/ontos/account") {
      return admission;
    }
    if (request.method === "GET" && path === "/api/ontos/carts") {
      return cartAdmission;
    }
    if (request.method === "GET" && ["/muj-ucet", "/produkt/vrut"].includes(path)) {
      return admissionReply.clone();
    }
    if (request.method !== "POST" || new URL(request.url).pathname !== "/api/ontos/account") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    const response = responses.shift();
    if (!response) {
      throw new Error("Unexpected account request");
    }
    arrived.resolve(null);
    return response;
  });
  browserAt(`${network.origin}/prihlaseni`);
  localStorage.clear();
});
afterEach(async () => {
  cleanup();
  try {
    await network.idle();
  } finally {
    await network.close();
  }
});
const requestAt = (index: number) => {
  const request = network.requests.at(index);
  if (!request) {
    throw new Error(`Missing account request ${index}`);
  }
  return request;
};
const input = (id: string) => {
  const element = document.querySelector<HTMLInputElement>(`input[id="${id}"]`);
  if (!element) {
    throw new Error(`Missing input ${id}`);
  }
  return element;
};
const fill = (id: string, value: string) => {
  fireEvent.change(input(id), { target: { value } });
};
const submit = (id: string) => {
  const { form } = input(id);
  if (!form) {
    throw new Error(`Missing form for ${id}`);
  }
  fireEvent.submit(form);
};
const resendButton = () => {
  const button = input("verification-resend-email").form?.querySelector<HTMLButtonElement>(
    'button[type="submit"]',
  );
  if (!button) {
    throw new Error("Missing resend control");
  }
  return button;
};
const login = () => {
  fill("login-email", "real@example.test");
  fill("login-password", credentialFixture);
  submit("login-password");
};
// The UI-kit checkbox toggles on a real pointer or keyboard activation, not on a bare synthetic click.
const checkboxNamed = (name: string) => {
  const element = screen
    .getAllByRole("checkbox")
    .find((candidate) => candidate.getAttribute("name") === name);
  if (!element) {
    throw new Error(`Missing checkbox ${name}`);
  }
  return element;
};
const expectRequiredPhone = () => {
  const phone = input("register-phone");
  expect(screen.getByText("Telefonní číslo", { selector: "label" }).textContent).toContain("*");
  expect(phone.required).toBe(true);
  fill("register-phone", "");
  expect(phone.checkValidity()).toBe(false);
  fill("register-phone", "   ");
  expect(phone.checkValidity()).toBe(false);
  fill("register-phone", "777 123 456");
  expect(phone.checkValidity()).toBe(true);
};
const fillRegistration = (overrides: Record<string, string> = {}) => {
  for (const [id, value] of Object.entries({
    "register-email": "real@example.test",
    "register-first-name": "Real",
    "register-last-name": "Customer",
    "register-password": credentialFixture,
    "register-password-confirm": credentialFixture,
    "register-phone": "+420777123456",
    ...overrides,
  })) {
    fill(id, value);
  }
};
const register = async (confirmation: string = credentialFixture) => {
  fillRegistration({ "register-password-confirm": confirmation });
  await userEvent.click(checkboxNamed("privacyConsent"));
  submit("register-password");
};
const registerB2b = async () => {
  fillRegistration();
  await userEvent.click(checkboxNamed("privacyConsent"));
  await userEvent.click(checkboxNamed("b2b"));
  fill("register-company-name", "AKROS Test s.r.o.");
  fill("register-company-ico", "12345678");
  submit("register-password");
};

describe("real customer forms", () => {
  it("does not navigate or store a profile when real authentication rejects the password", async () => {
    responses.push(Response.json({ message: "Nesprávný e-mail nebo heslo." }, { status: 401 }));
    render(<LoginForm />);
    expect(document.querySelector("#verification-resend-email")).toBeNull();
    login();
    await screen.findByRole("alert");
    expect(document.querySelector("#verification-resend-email")).toBeNull();
    await settleBrowser();
    expect(window.location.href).toBe(`${network.origin}/prihlaseni`);
    expect(network.requests.filter((request) => request.method === "GET")).toHaveLength(0);
    expect(localStorage).toHaveLength(0);
  });
  // `/muj-ucet` admits the session on the server and redirects an unfinished registration (order-history-admission).
  it("leaves admission to the account page, refreshes the shop around it and drops the previous customer's data", async () => {
    responses.push(Response.json({ outcome: "SESSION_CREATED" }));
    // A previous customer's cart and checkout on this device are gone once someone signs in.
    localStorage.setItem("akros-demo-carts-v1:AKROS-CZ", "{}");
    localStorage.setItem("akros-demo-cart-v3:AKROS-CZ", "{}");
    sessionStorage.setItem("sf-checkout-v2:AKROS-CZ:default", "{}");
    render(<LoginForm />);
    login();
    await arrived.promise;
    await settleBrowser();
    await waitFor(() => expect(window.location.pathname).toBe("/muj-ucet"));
    const destinationRequests = network.requests.filter(
      (request) => request.method === "GET" && new URL(request.url).pathname === "/muj-ucet",
    );
    // The page itself, then the refresh that shows a company's buyer the company's shop.
    expect(destinationRequests).toHaveLength(2);
    expect(localStorage).toHaveLength(0);
    expect(sessionStorage.getItem("sf-checkout-v2:AKROS-CZ:default")).toBeNull();
  });
  it("returns to the page the visitor came from, also after a refused attempt", async () => {
    responses.push(
      Response.json({ message: "Nesprávný e-mail nebo heslo." }, { status: 401 }),
      Response.json({ outcome: "SESSION_CREATED" }),
    );
    render(<LoginForm returnTo="/produkt/vrut?variant=m6#product-variants" />);
    login();
    await screen.findByRole("alert");
    login();
    await waitFor(() =>
      expect(window.location.href).toBe(
        `${network.origin}/produkt/vrut?variant=m6#product-variants`,
      ),
    );
    await settleBrowser();
  });
  it("opens the account of a signed-in customer at once, asking who they are only with the cart", async () => {
    cartAdmission = Response.json({
      customerAccountId: "customer",
      marketId: "50000000-0000-4000-8000-000000000001",
      revision: 0,
    });
    responses.push(Response.json({ outcome: "SESSION_CREATED" }));
    publishHeaderSession(null);
    render(<LoginForm />);
    login();
    await waitFor(() => expect(window.location.pathname).toBe("/muj-ucet"));
    await network.idle();
    // The harness router may keep the page of an earlier case; the shop's own questions are what counts here.
    expect(
      network.requests
        .map((request) => [request.method, new URL(request.url).pathname])
        .filter(([, path]) => path.startsWith("/api/")),
    ).toEqual([
      ["POST", "/api/ontos/account"],
      ["GET", "/api/ontos/carts"],
    ]);
  });
  it("keeps a guest's cart and checkout when the guest signs in", async () => {
    responses.push(Response.json({ outcome: "SESSION_CREATED" }));
    // The header read this browser as a guest's: "Košík i rozpracované údaje zůstanou zachované".
    publishHeaderSession("anonymous");
    localStorage.setItem("akros-demo-cart-v3:AKROS-CZ", '{"lines":2}');
    sessionStorage.setItem("sf-checkout-v2:AKROS-CZ:default", "{}");
    try {
      render(<LoginForm />);
      login();
      await arrived.promise;
      await settleBrowser();
      await waitFor(() => expect(window.location.pathname).toBe("/muj-ucet"));
      expect(localStorage.getItem("akros-demo-cart-v3:AKROS-CZ")).toBe('{"lines":2}');
      expect(sessionStorage.getItem("sf-checkout-v2:AKROS-CZ:default")).toBe("{}");
    } finally {
      publishHeaderSession(null);
      sessionStorage.clear();
    }
  });
  it("rejects mismatched passwords without submitting credentials", async () => {
    render(<RegistrationForm />);
    await register("different-password");
    await screen.findByRole("alert");
    await settleBrowser();
    expect(network.requests).toHaveLength(0);
  });
  it("sends phone and consent and truthfully acknowledges started enrollment, not a completed fake profile", async () => {
    responses.push(Response.json({ outcome: "ENROLLMENT_STARTED" }));
    render(<RegistrationForm />);
    await register();
    await screen.findByRole("status");
    await settleBrowser();
    expect(network.requests).toHaveLength(1);
    const request = requestAt(0);
    expect(new URL(request.url).pathname).toBe("/api/ontos/account");
    expect(request.method).toBe("POST");
    expect(await request.json()).toMatchObject({
      b2b: false,
      operation: "register",
      password: credentialFixture,
      passwordConfirmation: credentialFixture,
      phone: "+420777123456",
      termsAccepted: true,
    });
    expect(localStorage).toHaveLength(0);
    expect(input("register-email").form?.querySelector('button[type="submit"]')).toHaveProperty(
      "disabled",
      true,
    );
  });
  it("submits corrected registration details under a new request ID after a refusal", async () => {
    responses.push(
      Response.json({ message: "Zkontrolujte údaje." }, { status: 403 }),
      Response.json({ outcome: "ENROLLMENT_STARTED" }, { status: 202 }),
    );
    render(<RegistrationForm />);
    await register();
    const refusalMessage = await screen.findByRole("alert");
    expect(refusalMessage.textContent).toContain("Zkontrolujte údaje.");
    fill("register-phone", "+420777111333");
    submit("register-password");
    await screen.findByRole("status");
    await settleBrowser();
    expect(network.requests).toHaveLength(2);
    const first = await requestAt(0).json();
    const corrected = await requestAt(1).json();
    expect(corrected.phone).toBe("+420777111333");
    expect(corrected.requestId).toEqual(expect.any(String));
    expect(corrected.requestId).not.toBe(first.requestId);
  });
  it("keeps the AKROS phone required through B2C → B2B → B2C", async () => {
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros" }}>
        <RegistrationForm />
      </MarketProvider>,
    );
    expectRequiredPhone();
    await userEvent.click(checkboxNamed("b2b"));
    expectRequiredPhone();
    await userEvent.click(checkboxNamed("b2b"));
    expectRequiredPhone();
  });
  it("requires a phone only for B2B on ŠroubShop", async () => {
    responses.push(Response.json({ outcome: "ENROLLMENT_STARTED" }));
    render(
      <MarketProvider market={{ ...testMarket, brand: "sroubshop" }}>
        <RegistrationForm />
      </MarketProvider>,
    );
    fillRegistration({ "register-phone": "" });
    await userEvent.click(checkboxNamed("privacyConsent"));
    const phone = input("register-phone");
    const label = screen.getByText("Telefonní číslo", { selector: "label" });
    expect(phone.required).toBe(false);
    expect(label.textContent).not.toContain("*");
    expect(phone.checkValidity()).toBe(true);

    await userEvent.click(checkboxNamed("b2b"));
    expect(phone.required).toBe(true);
    expect(label.textContent).toContain("*");
    expect(phone.checkValidity()).toBe(false);
    fill("register-phone", "   ");
    expect(phone.checkValidity()).toBe(false);
    fill("register-phone", "");

    await userEvent.click(checkboxNamed("b2b"));
    expect(phone.required).toBe(false);
    expect(label.textContent).not.toContain("*");
    await userEvent.click(screen.getByRole("button", { name: "Vytvořit účet" }));
    await screen.findByRole("status");
    expect(await requestAt(0).json()).toMatchObject({ b2b: false, phone: "" });
  });
  it("shows company fields only for B2B registration and validates their required values before any request", async () => {
    responses.push(Response.json({ outcome: "ENROLLMENT_STARTED" }));
    render(<RegistrationForm />);
    expect(document.querySelector("#register-company-name")).toBeNull();
    expect(document.querySelector("#register-company-ico")).toBeNull();
    expect(document.querySelector("#register-company-dic")).toBeNull();
    fillRegistration();
    await userEvent.click(checkboxNamed("privacyConsent"));
    await userEvent.click(checkboxNamed("b2b"));
    expect(document.querySelector<HTMLInputElement>("#register-company-name")).not.toBeNull();
    expect(document.querySelector<HTMLInputElement>("#register-company-ico")).not.toBeNull();
    expect(document.querySelector<HTMLInputElement>("#register-company-dic")).not.toBeNull();

    submit("register-password");
    const missingName = await screen.findByRole("alert");
    expect(missingName.textContent).toBe("Vyplňte název firmy.");
    expect(network.requests).toHaveLength(0);

    fill("register-company-name", "AKROS Test s.r.o.");
    submit("register-password");
    const missingIco = await screen.findByRole("alert");
    expect(missingIco.textContent).toBe("Vyplňte IČO.");
    expect(network.requests).toHaveLength(0);

    fill("register-company-ico", "1234");
    submit("register-password");
    const invalidIco = await screen.findByRole("alert");
    expect(invalidIco.textContent).toBe("IČO musí mít 8 číslic.");
    expect(network.requests).toHaveLength(0);

    fill("register-company-ico", "12345678");
    fill("register-company-dic", "CZ123");
    submit("register-password");
    const invalidDic = await screen.findByRole("alert");
    expect(invalidDic.textContent).toBe("DIČ musí mít tvar CZ a 8 až 10 číslic.");
    expect(network.requests).toHaveLength(0);

    fill("register-company-dic", "cz12345678");
    submit("register-password");
    await screen.findByRole("status");
    await settleBrowser();
    expect(network.requests).toHaveLength(1);
    expect(await requestAt(0).json()).toMatchObject({
      b2b: true,
      companyName: "AKROS Test s.r.o.",
      dic: "cz12345678",
      ico: "12345678",
      operation: "register",
    });
    expect(document.querySelector("#register-company-name")).toBeNull();
  });
  it("confirms a pending B2B request apart from the started enrollment", async () => {
    responses.push(Response.json({ b2bRequest: "PENDING", outcome: "ENROLLMENT_STARTED" }));
    render(<RegistrationForm />);
    await registerB2b();
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Žádost o B2B účet byla přijata.");
    expect(status.textContent).toContain("Čeká na vyřízení.");
    expect(status.textContent).toContain("Registrace byla přijata.");
    expect(status.textContent).not.toContain("schválen");
    expect(screen.queryByRole("alert")).toBeNull();
    await settleBrowser();
  });
  it("shows an accepted B2B request separately from an account registration error", async () => {
    responses.push(
      Response.json(
        {
          b2bRequest: "PENDING",
          message: "Registraci se nepodařilo dokončit. Zkontrolujte údaje.",
        },
        { status: 403 },
      ),
    );
    render(<RegistrationForm />);
    await registerB2b();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Registraci se nepodařilo dokončit. Zkontrolujte údaje.");
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Žádost o B2B účet byla přijata.");
    expect(status.textContent).toContain("Čeká na vyřízení.");
    expect(status.textContent).not.toContain("Registrace byla přijata.");
    expect(input("register-email").form?.querySelector('button[type="submit"]')).toHaveProperty(
      "disabled",
      false,
    );
    await settleBrowser();
  });
  it("answers a repeated pending B2B request only with its state, apart from the account error", async () => {
    responses.push(
      Response.json(
        {
          b2bRequest: "ALREADY_PENDING",
          message: "Registraci se nepodařilo dokončit. Zkontrolujte údaje.",
        },
        { status: 403 },
      ),
    );
    render(<RegistrationForm />);
    await registerB2b();
    const status = await screen.findByRole("status");
    expect(status.textContent).toBe("Čeká na vyřízení.");
    expect(screen.getByRole("alert").textContent).toBe(
      "Registraci se nepodařilo dokončit. Zkontrolujte údaje.",
    );
    await settleBrowser();
  });
  it("does not confirm a B2B request when the staff lead could not be filed", async () => {
    responses.push(
      Response.json(
        { message: "Spojení s účtem je dočasně nedostupné. Zkuste to prosím znovu." },
        { status: 503 },
      ),
    );
    render(<RegistrationForm />);
    await registerB2b();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("dočasně nedostupné");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/Čeká na vyřízení/u)).toBeNull();
    await settleBrowser();
  });
});

it("offers email-only resend only after the owner rejects an unverified login", async () => {
  responses.push(
    Response.json(
      { code: "verification_required", message: "Nejprve potvrďte e-mail." },
      { status: 403 },
    ),
    Response.json({ outcome: "EMAIL_VERIFICATION_REQUESTED" }),
  );
  render(<LoginForm />);
  expect(document.querySelector("#verification-resend-email")).toBeNull();
  login();
  await waitFor(resendButton);
  fill("verification-resend-email", "waiting@example.test");
  fireEvent.click(resendButton());
  await screen.findByRole("status");
  await settleBrowser();
  expect(network.requests).toHaveLength(2);
  const request = requestAt(1);
  expect(new URL(request.url).pathname).toBe("/api/ontos/account");
  expect(request.method).toBe("POST");
  expect(await request.json()).toEqual({
    email: "waiting@example.test",
    operation: "resend-verification",
  });
  expect(window.location.href).toBe(`${network.origin}/prihlaseni`);
  expect(network.requests.filter((entry) => entry.method === "GET")).toHaveLength(0);
  expect(localStorage).toHaveLength(0);
});

it("disables resend while awaiting the owner and shows a real rate-limit refusal", async () => {
  const complete = Promise.withResolvers<Response>();
  const refusal = Response.json(
    { message: "Příliš mnoho pokusů. Zkuste to prosím později." },
    { status: 429 },
  );
  responses.push(
    Response.json(
      { code: "verification_required", message: "Nejprve potvrďte e-mail." },
      { status: 403 },
    ),
    complete.promise,
  );
  try {
    render(<LoginForm />);
    login();
    await waitFor(resendButton);
    fill("verification-resend-email", "waiting@example.test");
    arrived = Promise.withResolvers<null>();
    const resend = resendButton();
    fireEvent.click(resend);
    expect(resend).toHaveProperty("disabled", true);
    await arrived.promise;
    expect(network.requests).toHaveLength(2);
    complete.resolve(refusal);
    await waitFor(() =>
      expect(
        document
          .querySelector("#verification-resend-email")
          ?.closest("form")
          ?.querySelector('[role="alert"]'),
      ).not.toBeNull(),
    );
    await settleBrowser();
    expect(resend).toHaveProperty("disabled", false);
  } finally {
    complete.resolve(refusal);
  }
});

it("clears the verification offer when another login is rejected for a different reason", async () => {
  responses.push(
    Response.json(
      { code: "verification_required", message: "Nejprve potvrďte e-mail." },
      { status: 403 },
    ),
    Response.json({ message: "Nesprávný e-mail nebo heslo." }, { status: 401 }),
  );
  render(<LoginForm />);
  login();
  await waitFor(resendButton);
  login();
  await waitFor(() => expect(document.querySelector("#verification-resend-email")).toBeNull());
  await screen.findByRole("alert");
});

it("does not infer verification state from a translated error message", async () => {
  responses.push(Response.json({ message: "Nejprve potvrďte e-mail." }, { status: 403 }));
  render(<LoginForm />);
  login();
  await waitFor(() => expect(document.querySelector("#verification-resend-email")).toBeNull());
  await screen.findByRole("alert");
});
