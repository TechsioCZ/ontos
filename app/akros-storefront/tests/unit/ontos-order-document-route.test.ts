import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { orderDocumentHref } from "@/ontos/order-model";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";
import { ownerDouble, stubStorefrontClient } from "../support/owner-relay";
import { storefrontApiDouble } from "../support/storefront-api";

const clientRequestId = "sf-12345678-1234-4234-8234-123456789abc";
const orderId = "5a1e8e88-70fc-4ddc-aeab-9faa0162b944";
const legalEntityId = "71000000-0000-4000-8000-000000000024";
const portalSession = "commerce-portal.session_token=admitted";
const account = {
  email: "verified@example.test",
  id: "portal-customer-1",
  name: "Customer",
  partyId: "admitted-party-1",
  tenantId: "admitted-tenant",
};
const invoice = { kind: "INVOICE", number: "FV-12/2025" } as const;
const pdf = "%PDF-1.7\n%%EOF\n";
const order = {
  clientRequestId,
  createdAt: "2026-12-17T10:00:00.000Z",
  customerAccountId: account.id,
  erpState: {
    documents: [{ ...invoice, file: { byteSize: pdf.length, filename: "Faktura FV-12/2025.pdf" } }],
    observedAt: "2026-12-18T09:00:00.000Z",
  },
  id: orderId,
  lines: [],
  number: "OBJ-2026-0056",
  status: "SHIPPED",
  totalMinor: 12_062,
  totalVatMinor: 2093,
  updatedAt: "2026-12-17T10:00:00.000Z",
};

const decodeRead = Schema.decodeUnknownSync(
  Schema.Struct({
    orderDocument: Schema.optionalKey(
      Schema.Struct({
        clientRequestId: Schema.String,
        kind: Schema.String,
        number: Schema.String,
        orderId: Schema.String,
      }),
    ),
    view: Schema.optionalKey(
      Schema.Struct({
        storefrontCustomerOrders: Schema.optionalKey(
          Schema.Struct({
            customerAccountId: Schema.String,
            orderId: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    ),
  }),
);

let network: Awaited<ReturnType<typeof serveHttp>>;
/** The proofs Merchandise was asked to serve a document for. */
let proofs: string[];

beforeEach(async () => {
  rstest.resetModules();
  proofs = [];
  const { GET } = await import("@/app/api/ontos/orders/[order]/documents/[document]/route");
  const shell = storefrontApiDouble(
    (call) =>
      call.route === "GET /portal-account"
        ? Response.json(
            call.cookie === portalSession
              ? { account, state: "authenticated" }
              : { state: "anonymous" },
          )
        : new Response(null, { status: 404 }),
    ownerDouble((owner) => {
      const read = decodeRead(owner.query ?? {});
      if (read.orderDocument !== undefined) {
        const asked = read.orderDocument;
        proofs.push(asked.clientRequestId);
        // Merchandise serves the PDF only for the order's own secret submission id.
        return asked.orderId === orderId &&
          asked.clientRequestId === clientRequestId &&
          asked.kind === invoice.kind &&
          asked.number === invoice.number
          ? Response.json({
              contentBase64: Buffer.from(pdf).toString("base64"),
              contentSha256: "a".repeat(64),
              filename: "Faktura FV-12/2025.pdf",
              mimeType: "application/pdf",
            })
          : Response.json({ _tag: "MediaNotFoundProblem", status: 404 }, { status: 404 });
      }
      const selection = read.view?.storefrontCustomerOrders;
      if (selection !== undefined) {
        const found = selection.customerAccountId === account.id && selection.orderId === orderId;
        return Response.json({
          orders: found ? [order] : [],
          products: [],
          revision: 1,
          totalOrders: found ? 1 : 0,
        });
      }
      return Response.json({ message: `Unexpected request: ${owner.path}` }, { status: 404 });
    }),
  );
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    const match = /^\/api\/ontos\/orders\/(?<order>[^/]+)\/documents\/(?<document>[^/]+)$/u.exec(
      pathname,
    );
    if (match?.groups !== undefined) {
      const { document = "", order: asked = "" } = match.groups;
      const context = nextRequest(request.url, { headers: request.headers, method: "GET" });
      try {
        return await context.run(() =>
          GET(context.request, {
            params: Promise.resolve({ document, order: asked }),
          }),
        );
      } finally {
        await context.close();
      }
    }
    return await shell(request);
  });
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", legalEntityId);
});

afterEach(async () => {
  try {
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

const download = async (href: string, cookie?: string) => {
  const headers = new Headers({ origin: network.origin });
  if (cookie !== undefined) {
    headers.set("cookie", cookie);
  }
  const response = await fetch(`${network.origin}${href}`, { headers });
  await network.idle();
  return response;
};

describe("GET /api/ontos/orders/[order]/documents/[document]", () => {
  it("serves the signed-in customer's own document as a PDF attachment, by the order's proof", async () => {
    const response = await download(orderDocumentHref(orderId, invoice), portalSession);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="Faktura FV-12/2025.pdf"; filename*=UTF-8''${encodeURIComponent("Faktura FV-12/2025.pdf")}`,
    );
    expect(await response.text()).toBe(pdf);
    expect(proofs).toEqual([clientRequestId]);
  });

  it("serves a guest or an e-mail link by the proof in the link, and nothing for a wrong one", async () => {
    const guest = await download(orderDocumentHref(orderId, invoice, clientRequestId));
    expect(guest.status).toBe(200);
    const guessed = "sf-00000000-0000-4000-8000-000000000000";
    const wrong = await download(orderDocumentHref(orderId, invoice, guessed));
    expect(wrong.status).toBe(404);
    expect(proofs).toEqual([clientRequestId, guessed]);
  });

  it("answers 404 without a proof, for another customer's order and for a malformed document key", async () => {
    const unproven = await download(orderDocumentHref(orderId, invoice));
    const foreign = await download(
      orderDocumentHref("0b7c2a8e-5f0d-4b7a-9a43-6a1e2f3d4c5b", invoice),
      portalSession,
    );
    const malformed = await download(
      `/api/ontos/orders/${orderId}/documents/INVOICE`,
      portalSession,
    );
    expect([unproven.status, foreign.status, malformed.status]).toEqual([404, 404, 404]);
    expect(proofs).toEqual([]);
  });
});
