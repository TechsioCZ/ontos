import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Option, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { CustomerConsents } from "@/features/account/customer-consents";
import type { RetailConsent } from "@/ontos/retail-consent-model";
import { renderStorefront as render } from "../support/storefront";
import { browserAt, serveHttp } from "../support/http";

const noticeId = "22222222-2222-4222-8222-222222222222";
const emailConsent: RetailConsent = {
  channel: "EMAIL",
  consentId: "consent-email",
  notice: {
    language: "cs",
    noticeId,
    wording: "Text e-mailového souhlasu.",
  },
  purposeMeaning: "Novinky e-mailem.",
  revision: 0,
  state: "NOT_GIVEN",
};
const otherConsent: RetailConsent = {
  consentId: "consent-other",
  purposeMeaning: "Zpracování údajů.",
  revision: 2,
  state: "GIVEN",
};

const ChangeSchema = Schema.Struct({
  consentId: Schema.String,
  expectedRevision: Schema.Number,
  noticeId: Schema.optionalKey(Schema.String),
  requestId: Schema.String,
  state: Schema.Literals(["GIVEN", "WITHDRAWN"]),
});
type Change = typeof ChangeSchema.Type;
const decodeChange = Schema.decodeUnknownOption(ChangeSchema);

const updated = (item: RetailConsent, state: "GIVEN" | "WITHDRAWN"): RetailConsent => {
  if (state === "GIVEN") {
    const { notice: _notice, ...withoutNotice } = item;
    return { ...withoutNotice, revision: item.revision + 1, state };
  }
  return { ...item, revision: item.revision + 1, state };
};

describe("customer consents UI", () => {
  let network: Awaited<ReturnType<typeof serveHttp>>;
  let consents: RetailConsent[];
  let requests: Change[];
  let reads: number;

  beforeEach(async () => {
    consents = [emailConsent, otherConsent];
    requests = [];
    reads = 0;
    network = await serveHttp(async (request) => {
      if (new URL(request.url).pathname !== "/api/ontos/account/consents") {
        return new Response("Not found", { status: 404 });
      }
      if (request.method === "GET") {
        reads += 1;
        return Response.json({ consents });
      }
      const raw: unknown = await request.json().catch(() => null);
      const change = Option.getOrNull(decodeChange(raw));
      if (change === null) {
        return Response.json({ message: "Invalid" }, { status: 400 });
      }
      requests.push(change);
      consents = consents.map((item) =>
        item.consentId === change.consentId ? updated(item, change.state) : item,
      );
      return Response.json({ outcome: "SAVED" });
    });
    browserAt(network.origin);
  });

  afterEach(async () => {
    cleanup();
    await network.idle();
    await network.close();
  });

  it("shows notices, gives and withdraws a marketing consent and withdraws another own consent", async () => {
    const user = userEvent.setup();
    render(<CustomerConsents initial={{ consents, state: "ready" }} />);
    expect(screen.getByText("Text e-mailového souhlasu.")).toBeTruthy();
    const marketing = () =>
      document.querySelector<HTMLElement>(`[data-account-consent="${emailConsent.consentId}"]`);
    const checkbox = screen.getByRole("checkbox", {
      name: "Souhlasím se zasíláním novinek a obchodních nabídek e-mailem",
    });
    expect(marketing()?.dataset.accountConsentState).toBe("NOT_GIVEN");
    expect(checkbox.getAttribute("aria-checked")).toBe("false");

    await user.click(checkbox);
    await waitFor(() => expect(screen.getByText("Souhlas byl uložen.")).toBeTruthy());
    expect(requests[0]).toMatchObject({
      consentId: emailConsent.consentId,
      expectedRevision: 0,
      noticeId,
      state: "GIVEN",
    });
    expect(requests[0]?.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
    );
    expect(marketing()?.dataset.accountConsentState).toBe("GIVEN");
    expect(marketing()?.textContent).toContain("Souhlas udělen");
    expect(reads).toBeGreaterThan(0);

    const checked = screen.getByRole("checkbox", {
      name: "Souhlasím se zasíláním novinek a obchodních nabídek e-mailem",
    });
    expect(checked.getAttribute("aria-checked")).toBe("true");
    await user.click(checked);
    await waitFor(() => expect(screen.getByText("Souhlas byl odvolán.")).toBeTruthy());
    expect(requests[1]).toMatchObject({
      consentId: emailConsent.consentId,
      expectedRevision: 1,
      state: "WITHDRAWN",
    });
    expect(marketing()?.dataset.accountConsentState).toBe("WITHDRAWN");

    const otherCard = document.querySelector<HTMLElement>(
      `[data-account-consent="${otherConsent.consentId}"]`,
    );
    if (otherCard === null) {
      throw new TypeError("Missing other consent card");
    }
    const otherButton = otherCard.querySelector<HTMLButtonElement>("button");
    if (otherButton === null) {
      throw new TypeError("Missing withdraw button");
    }
    await user.click(otherButton);
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2]).toMatchObject({
      consentId: otherConsent.consentId,
      expectedRevision: 2,
      state: "WITHDRAWN",
    });
    await waitFor(() =>
      expect(
        document
          .querySelector<HTMLElement>(`[data-account-consent="${otherConsent.consentId}"]`)
          ?.querySelector("button") ?? null,
      ).toBeNull(),
    );
  });

  it("offers a retry when the initial consent list was unavailable", async () => {
    const user = userEvent.setup();
    render(<CustomerConsents initial={{ state: "unavailable" }} />);
    expect(screen.getByRole("alert").textContent).toContain("Souhlasy se teď nepodařilo načíst");
    await user.click(screen.getByRole("button", { name: "Zkusit znovu" }));
    await waitFor(() => expect(screen.getByText("Text e-mailového souhlasu.")).toBeTruthy());
    expect(reads).toBe(1);
  });
});
