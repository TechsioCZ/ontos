import "server-only";
import { randomUUID } from "node:crypto";
import { StorefrontInquiryReceiptSchema } from "@app/commerce-storefront-api-contracts/storefront-inquiries";
import { createOperation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import { channelFor } from "@/ontos/channel";
import { storefrontAction } from "@/ontos/gateway";
import {
  guardTransport,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { inquiryActionPayload, parseInquirySubmission } from "@/ontos/inquiry-model";
import { storefrontRuntime } from "@/ontos/runtime";

const line = Schema.Trim.check(Schema.isPattern(/^[^\p{Cc}\p{Zl}\p{Zp}<>]+$/u));
const application = Schema.decodeUnknownOption(
  Schema.Struct({
    company: line.check(Schema.isMaxLength(160)),
    email: line,
    ico: Schema.String.check(Schema.isPattern(/^\d{8}$/u)),
    name: line,
    requestId: Schema.String,
  }),
  { onExcessProperty: "error" },
);
const receipt = Schema.is(StorefrontInquiryReceiptSchema);
const invalid = "Zkontrolujte jméno, e-mail, název firmy a osmimístné IČO.";
const unconfirmed = "Přijetí žádosti se nepodařilo potvrdit. Zkuste to prosím znovu.";

const prepare = (body: Schema.JsonObject) => {
  const data = Option.getOrNull(application(body));
  if (!data) {
    return null;
  }
  const { company, email, ico, name, requestId } = data;
  const inquiry = parseInquirySubmission({
    email,
    kind: "CONTACT",
    message: `Firma: ${company}\nIČO: ${ico}\nÚdaje uvedl žadatel. Před zasláním pozvánky ručně ověřte firmu a oprávnění žadatele.`,
    name,
    requestId,
    subject: `B2B – žádost o přístup | IČO ${ico}`,
  });
  return inquiry && inquiryActionPayload(inquiry);
};

export const POST = async (request: Request) => {
  if (channelFor(request.headers.get("host") ?? "") !== "B2B") {
    return new Response(null, { status: 404 });
  }
  const t = requestDictionary(request);
  const operation = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guardTransport(request, t);
    if (request.headers.get("origin") !== requestOrigin(request)) {
      throw new RequestError(403, t.server.request.foreignOrigin);
    }
    if (new URL(request.url).search) {
      throw new RequestError(400, invalid);
    }
    const payload = prepare(await jsonBody(request, t, operation));
    if (!payload) {
      throw new RequestError(400, invalid);
    }
    const { storefrontInquiry: inquiry, ...task } = payload;
    // Work deduplicates by requestId; a fresh action key recovers a lost receipt.
    const result = await storefrontAction(
      "/inquiries",
      { ...task, inquiry },
      `sf-inquiry-${inquiry.requestId}-${randomUUID()}`,
      { operation },
    );
    if (receipt(result) && result.requestId === inquiry.requestId && result.taskId.trim() !== "") {
      return Response.json({ submitted: true }, { headers: { "cache-control": "no-store" } });
    }
  } catch (error) {
    if (Schema.is(Schema.instanceOf(RequestError))(error)) {
      return problem(error, unconfirmed);
    }
  } finally {
    operation.dispose();
  }
  return Response.json(
    { message: unconfirmed },
    { headers: { "cache-control": "no-store" }, status: 503 },
  );
};
