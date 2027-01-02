import { Effect, Option, Schema } from "effect";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { randomUUID } from "node:crypto";
import { getBrand } from "@/brand";
import { readProducts } from "@/ontos/catalog-server";
import { portalCookie } from "@/ontos/account";
import { OntosError, staffShopper, storefrontAction } from "@/ontos/gateway";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { inquiryActionPayload, parseInquirySubmission } from "@/ontos/inquiry-model";
import type { InquiryProduct } from "@/ontos/inquiry-model";
import { storefrontRuntime } from "@/ontos/runtime";

const decodeReceipt = Schema.decodeUnknownOption(
  Schema.Struct({ requestId: Schema.String, taskId: Schema.String.check(Schema.isMinLength(1)) }),
);

export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const inquiry = parseInquirySubmission(await jsonBody(request, t, lifetime));
    if (inquiry === null) {
      throw new RequestError(400, t.server.inquiry.invalid);
    }
    // Resolve product identity now: a stale browser label or a caller-supplied URL is never persisted.
    let product: InquiryProduct | undefined;
    if (inquiry.productId !== undefined) {
      const page = await readProducts(
        { pageSize: 1, productIds: [inquiry.productId] },
        "card",
        true,
        { operation: lifetime },
      );
      const record = page.products.find((item) => item.id === inquiry.productId);
      if (record === undefined) {
        throw new RequestError(404, t.server.inquiry.productGone);
      }
      product = { productId: record.id, productName: record.name, productSlug: record.slug };
    }
    // The owner refuses a text beyond its limits; ask the customer to shorten it instead of clipping it.
    const payload = inquiryActionPayload(inquiry, product);
    if (payload === null) {
      throw new RequestError(400, t.server.inquiry.invalid);
    }
    // A new Action key lets a deliberate resend recover its receipt; Work Tasks deduplicates unchanged fields by requestId.
    const { storefrontInquiry, ...task } = payload;
    const raw = await storefrontAction(
      "/inquiries",
      { ...task, inquiry: storefrontInquiry },
      `sf-inquiry-${storefrontInquiry.requestId}-${randomUUID()}`,
      {
        operation: lifetime,
        shopper: staffShopper(portalCookie(request.headers.get("cookie")), requestOrigin(request)),
      },
    );
    const receipt = Option.getOrUndefined(decodeReceipt(raw));
    if (receipt?.requestId !== inquiry.requestId) {
      throw new Error("Task persistence was not confirmed");
    }
    return Response.json({ taskId: receipt.taskId }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (OntosError.is(error) && error.status === 403) {
      storefrontRuntime.runSync(Effect.logError("[AKROS] Inquiry owner authorization denied"));
      const { contact } = getBrand();
      return Response.json(
        { message: t.server.inquiry.formUnavailable(contact.email, contact.phone?.display) },
        { headers: { "cache-control": "no-store" }, status: 503 },
      );
    }
    return problem(error, t.server.inquiry.unconfirmed);
  } finally {
    lifetime.dispose();
  }
};
