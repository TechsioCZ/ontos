import { afterEach, expect, it } from "@rstest/core";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Request as BrowserRequest } from "happy-dom";
import { CustomerNewsletterConsentForm } from "@/features/account/customer-newsletter-consent";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { cs } from "@/i18n/cs";
import { customerConsentInput } from "@/ontos/consent-model";
import type { CustomerNewsletterConsent } from "@/ontos/consent-model";
import { MarketProvider } from "@/ontos/market-context";
import { testMarket } from "../support/market-fixture";

const copy = cs.account.newsletter;
const notice = { language: "cs", noticeVersionId: "notice-v1", wording: "Test newsletter" };
const absent: CustomerNewsletterConsent = { decision: "ABSENT", notice, revision: 0 };
const granted: CustomerNewsletterConsent = { decision: "GRANTED", notice, revision: 1 };
const withdrawn: CustomerNewsletterConsent = { decision: "WITHDRAWN", notice, revision: 2 };
const originalUrl = window.location.href;
const originalInterceptor = window.happyDOM.settings.fetch.interceptor;

// Happy DOM's browser handles the actual form requests, including beacons, without opening a socket.
const intercept = (...answers: (CustomerNewsletterConsent | 409 | "malformed")[]) => {
  const requests: BrowserRequest[] = [];
  window.happyDOM.settings.fetch.interceptor = {
    beforeAsyncRequest: async ({ request, window: browser }) => {
      requests.push(request);
      const answer = answers.shift();
      if (answer === "malformed") {
        return new browser.Response("not JSON");
      }
      if (answer === 409 || answer === undefined) {
        return browser.Response.json({}, { status: answer ?? 503 });
      }
      return browser.Response.json({ consent: answer });
    },
  };
  return requests;
};

afterEach(() => {
  cleanup();
  window.happyDOM.settings.fetch.interceptor = originalInterceptor;
  window.localStorage.clear();
  window.happyDOM.setURL(originalUrl);
});

const CartControl = () => {
  const { dispatch, itemCount } = useCart();
  const item = {
    imageAlt: "Screw",
    imageSrc: "/screw.png",
    minimumQuantity: 1,
    name: "Screw",
    priceMinor: 1200,
    productId: "screw",
    sku: "SKU-1",
    slug: "screw",
    stockCount: 10,
    unit: "ks",
  };
  return (
    <button onClick={() => dispatch({ item, quantity: 1, type: "add" })} type="button">
      Cart: {itemCount}
    </button>
  );
};

it.each(["b2c", "b2b"])(
  "keeps repeated newsletter changes separate from cart and tracking on %s",
  async (site) => {
    const origin = `https://${site}.example.invalid`;
    window.happyDOM.setURL(`${origin}/account`);
    const user = userEvent.setup();
    const regranted = { ...granted, revision: 3 };
    const withdrawnAgain = { ...withdrawn, revision: 4 };
    const requests = intercept(absent, granted, withdrawn, regranted, withdrawnAgain);
    render(
      <MarketProvider market={{ ...testMarket, business: site === "b2b" }}>
        <CartProvider>
          <CartControl />
          <CustomerNewsletterConsentForm />
        </CartProvider>
      </MarketProvider>,
    );
    const checkbox = await screen.findByRole<HTMLInputElement>("checkbox", { name: copy.label });
    expect(checkbox.checked).toBe(false);
    await user.click(screen.getByRole("button", { name: "Cart: 0" }));
    await screen.findByRole("button", { name: "Cart: 1" });
    expect(requests.map(({ method }) => method)).toEqual(["GET"]);
    expect(checkbox.checked).toBe(false);
    const cartKey = "akros-demo-cart-v3";
    const cart = window.localStorage.getItem(cartKey);
    expect(cart).not.toBeNull();
    const ids = new Set<string>();
    const choose = async ({ decision, revision }: CustomerNewsletterConsent) => {
      await user.click(checkbox);
      await screen.findByText(copy.saved);
      expect(checkbox.checked).toBe(decision === "GRANTED");
      const body: unknown = await requests[revision].json();
      expect(body).toEqual({
        decision,
        expectedRevision: revision - 1,
        noticeAcknowledged: decision === "GRANTED",
        noticeVersionId: notice.noticeVersionId,
        requestId: expect.any(String),
      });
      const choice = customerConsentInput(body);
      if (!choice) {
        throw new Error("The form must issue a valid newsletter choice");
      }
      ids.add(choice.requestId);
      expect(window.localStorage).toHaveLength(1);
      expect(window.localStorage.getItem(cartKey)).toBe(cart);
      expect(window.sessionStorage).toHaveLength(0);
      expect(document.cookie).toBe("");
      expect(document.querySelector("script, iframe, img")).toBeNull();
      expect("dataLayer" in window).toBe(false);
    };
    await choose(granted);
    await choose(withdrawn);
    await choose(regranted);
    await choose(withdrawnAgain);
    expect(ids.size).toBe(4);
    expect(requests.map(({ method, url }) => `${method} ${url}`)).toEqual(
      ["GET", "POST", "POST", "POST", "POST"].map(
        (method) => `${method} ${origin}/api/ontos/account/consent`,
      ),
    );
  },
);

it.each([
  { ...granted, revision: 3 },
  { ...granted, notice: { ...notice, noticeVersionId: "other" } },
  { ...granted, decision: "WITHDRAWN" as const },
])("does not claim a save for an unrelated response %#", async (answer) => {
  const user = userEvent.setup();
  const requests = intercept(absent, answer);
  render(<CustomerNewsletterConsentForm />);
  await user.click(await screen.findByRole("checkbox"));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(copy.notConfirmed);
  expect(screen.queryByText(copy.saved)).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(requests).toHaveLength(2);
});

it("reloads a conflicting withdrawal without silently retrying an old grant", async () => {
  const user = userEvent.setup();
  const requests = intercept(absent, 409, withdrawn);
  render(<CustomerNewsletterConsentForm />);
  await user.click(await screen.findByRole("checkbox"));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(copy.changed);
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
  expect(screen.queryByText(/Stav v OntOS/u)).toBeNull();
  expect(screen.queryByText(copy.saved)).toBeNull();
  expect(requests.map(({ method }) => method)).toEqual(["GET", "POST", "GET"]);
});

it("shows the consent wording and acknowledgement in the details popover", async () => {
  const user = userEvent.setup();
  intercept(absent);
  render(<CustomerNewsletterConsentForm />);
  expect(await screen.findByRole("checkbox", { name: copy.label })).toBeTruthy();
  expect(screen.queryByText(notice.wording)).toBeNull();
  await user.click(screen.getByRole("button", { name: copy.detailsAction }));
  expect(await screen.findByText(notice.wording)).toBeTruthy();
  expect(screen.getByText(copy.acknowledgement)).toBeTruthy();
});

it("locks an unconfirmed withdrawal and retries the same intent only on another explicit click", async () => {
  const user = userEvent.setup();
  const requests = intercept(granted, "malformed", granted, withdrawn);
  render(<CustomerNewsletterConsentForm />);
  await user.click(await screen.findByRole("checkbox"));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(copy.changeUnconfirmed);
  expect(screen.queryByRole("checkbox")).toBeNull();
  await user.click(screen.getByRole("button", { name: copy.reload }));
  const checkbox = await screen.findByRole<HTMLInputElement>("checkbox");
  expect(checkbox.checked).toBe(true);
  await user.click(checkbox);
  await screen.findByText(copy.saved);
  expect(checkbox.checked).toBe(false);
  expect(requests.map(({ method }) => method)).toEqual(["GET", "POST", "GET", "POST"]);
  expect(await requests[3].json()).toEqual(await requests[1].json());
});

it("reports a failed conflict reload instead of presenting it as a verified new choice", async () => {
  const user = userEvent.setup();
  const requests = intercept(absent, 409, "malformed");
  render(<CustomerNewsletterConsentForm />);
  await user.click(await screen.findByRole("checkbox"));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(copy.unavailable);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(requests.map(({ method }) => method)).toEqual(["GET", "POST", "GET"]);
});
