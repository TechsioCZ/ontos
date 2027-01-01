import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Option, Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { CustomerConsents } from "@/features/account/customer-consents";
import { cs } from "@/i18n/cs";
import type { CustomerNewsletterConsent } from "@/ontos/consent-model";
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

const ConsentChoiceSchema = Schema.Struct({
  decision: Schema.Literals(["GRANTED", "WITHDRAWN"]),
  expectedRevision: Schema.Number,
});
const decodeConsentChoice = Schema.decodeUnknownOption(ConsentChoiceSchema);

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
  let newsletter: CustomerNewsletterConsent;
  let denied: boolean;
  let requests: Change[];
  let reads: number;

  beforeEach(async () => {
    consents = [emailConsent, otherConsent];
    newsletter = {
      decision: "ABSENT",
      notice: {
        language: "cs",
        noticeVersionId: "newsletter.cs.v1",
        wording: "Text newsletterového souhlasu.",
      },
      revision: 0,
    };
    denied = false;
    requests = [];
    reads = 0;
    network = await serveHttp(async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/ontos/account/consent") {
        if (request.method === "GET") {
          return Response.json({ consent: newsletter });
        }
        const choice = Option.getOrNull(
          decodeConsentChoice(await request.json().catch(() => null)),
        );
        if (choice === null) {
          return Response.json({ message: "Invalid" }, { status: 400 });
        }
        if (choice.expectedRevision !== newsletter.revision) {
          return Response.json({ message: "Stav se změnil." }, { status: 409 });
        }
        newsletter = {
          decision: choice.decision,
          notice: newsletter.notice,
          revision: newsletter.revision + 1,
        };
        return Response.json({ consent: newsletter });
      }
      if (path !== "/api/ontos/account/consents") {
        return new Response("Not found", { status: 404 });
      }
      if (denied) {
        return Response.json(
          { message: "Tuto změnu souhlasu nemáte oprávnění provést." },
          { status: 403 },
        );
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
    const marketingLabel = "Souhlasím se zasíláním novinek a obchodních nabídek e-mailem";
    const checkbox = screen.getByRole("checkbox", { checked: false, name: marketingLabel });
    expect(screen.getByText("Bez rozhodnutí")).toBeTruthy();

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
    expect(screen.getAllByText("Souhlas udělen")).toHaveLength(2);
    expect(reads).toBeGreaterThan(0);
    const checked = screen.getByRole("checkbox", { checked: true, name: marketingLabel });
    await user.click(checked);
    await waitFor(() => expect(screen.getByText("Souhlas byl odvolán.")).toBeTruthy());
    expect(requests[1]).toMatchObject({
      consentId: emailConsent.consentId,
      expectedRevision: 1,
      state: "WITHDRAWN",
    });
    expect(screen.getByText("Souhlas odvolán")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Zpracování údajů." })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Odvolat souhlas" }));
    await waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2]).toMatchObject({
      consentId: otherConsent.consentId,
      expectedRevision: 2,
      state: "WITHDRAWN",
    });
    await waitFor(() => expect(screen.getAllByText("Souhlas odvolán")).toHaveLength(2));
    expect(screen.queryByRole("button", { name: "Odvolat souhlas" })).toBeNull();
  });

  it("offers a retry when the initial consent list was unavailable", async () => {
    const user = userEvent.setup();
    render(<CustomerConsents initial={{ state: "unavailable" }} />);
    expect(screen.getByRole("alert").textContent).toContain("Souhlasy se teď nepodařilo načíst");
    await user.click(screen.getByRole("button", { name: "Zkusit znovu" }));
    await waitFor(() => expect(screen.getByText("Text e-mailového souhlasu.")).toBeTruthy());
    expect(reads).toBe(1);
  });

  it("shows and saves the newsletter consent when the consent list is forbidden", async () => {
    denied = true;
    const newsletterCopy = cs.account.newsletter;
    const user = userEvent.setup();
    render(<CustomerConsents initial={{ state: "newsletter" }} />);
    expect(screen.getByRole("heading", { level: 2, name: "Souhlasy" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    const checkbox = await screen.findByRole<HTMLInputElement>("checkbox", {
      checked: false,
      name: newsletterCopy.label,
    });
    expect(screen.queryByText("Text newsletterového souhlasu.")).toBeNull();
    await user.click(checkbox);
    await waitFor(() => expect(screen.getByText(newsletterCopy.saved)).toBeTruthy());
    expect(newsletter).toMatchObject({ decision: "GRANTED", revision: 1 });
    await user.click(screen.getByRole("button", { name: newsletterCopy.detailsAction }));
    expect(await screen.findByText("Text newsletterového souhlasu.")).toBeTruthy();
    expect(screen.getByText(newsletterCopy.acknowledgement)).toBeTruthy();
    cleanup();
    render(<CustomerConsents initial={{ state: "newsletter" }} />);
    const reloaded = await screen.findByRole<HTMLInputElement>("checkbox", {
      checked: true,
      name: newsletterCopy.label,
    });
    expect(reloaded.checked).toBe(true);
  });

  it("falls back to the newsletter consent when the consent list becomes forbidden", async () => {
    denied = true;
    const newsletterCopy = cs.account.newsletter;
    const user = userEvent.setup();
    render(<CustomerConsents initial={{ state: "unavailable" }} />);
    expect(screen.getByRole("alert").textContent).toContain("Souhlasy se teď nepodařilo načíst");
    await user.click(screen.getByRole("button", { name: "Zkusit znovu" }));
    const checkbox = await screen.findByRole<HTMLInputElement>("checkbox", {
      checked: false,
      name: newsletterCopy.label,
    });
    expect(checkbox.checked).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Text newsletterového souhlasu.")).toBeNull();
  });
});
