import "server-only";
import { Effect, Option, Schema } from "effect";
import { flow } from "effect/Function";
import { storefrontRuntime } from "@/ontos/runtime";
import { getConfig } from "@/ontos/config";
import { requestDictionary } from "@/ontos/http";
import { traceIdOf, upstreamTraceparent } from "@/ontos/request-trace";
import { shellFetch } from "@/ontos/shell-fetch";

const isError = Schema.is(Schema.instanceOf(Error));
const receiptRows = Schema.decodeUnknownOption(
  Schema.Struct({ deliveries: Schema.Array(Schema.Unknown) }),
);
/** The Shell names when this company's order e-mails started; null: its orders get no e-mails at all. */
const orderEmailsSince = Schema.decodeUnknownOption(
  Schema.Struct({ orderEmailsSince: Schema.NullOr(Schema.String) }),
);

const receiptFields = Schema.Struct({
  event: Schema.Literals([
    "ORDER_CREATED",
    "PAYMENT_PENDING",
    "PAYMENT_CONFIRMED",
    "CONFIRMED",
    "SHIPPED",
    "DELIVERED",
    "CANCELLED",
  ]),
  eventLabel: Schema.optional(Schema.Unknown),
  sentAt: Schema.optional(Schema.Unknown),
  status: Schema.Literals(["SENDING", "SENT", "RETRY", "FAILED", "UNKNOWN", "SKIPPED"]),
});
const decodeLabel = Schema.decodeUnknownOption(Schema.String.check(Schema.isMaxLength(80)));
const decodeSentAt = Schema.decodeUnknownOption(Schema.String);
const decodeReceipt = flow(
  Schema.decodeUnknownOption(receiptFields),
  Option.map(({ event, eventLabel, sentAt, status }) => ({
    event,
    eventLabel: Option.getOrNull(decodeLabel(eventLabel)),
    sentAt: Option.getOrNull(decodeSentAt(sentAt)),
    status,
  })),
);
export const GET = async (request: Request) => {
  const t = requestDictionary(request).server.orderEmails;
  const query = new URL(request.url).searchParams;
  const orderNumber = query.get("orderNumber") ?? "";
  // Only the buyer sees receipts: the dispatcher matches the order number AND the e-mail it was placed with.
  const email = (query.get("email") ?? "").trim();
  if (!/^[A-Z0-9][A-Z0-9-]{2,39}$/u.test(orderNumber)) {
    return Response.json({ message: t.invalidNumber }, { status: 400 });
  }
  if (email.length > 254 || !/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u.test(email)) {
    return Response.json({ message: t.missingEmail }, { status: 400 });
  }
  try {
    const { legalEntityId, shellUrl } = getConfig();
    const params = new URLSearchParams([
      // The Shell's receipt source for storefront orders; any other value is rejected as invalid_query.
      ["source", "akros-order"],
      ["subjectNumber", orderNumber],
      ["recipient", email],
      // Receipts are read in the company this storefront sells for, where its orders and their e-mails live.
      ["legalEntityId", legalEntityId],
    ]);
    const traceId = traceIdOf(request.headers.get("traceparent"));
    const upstream = await shellFetch(
      `${shellUrl}/shell-super-app-api/email/deliveries?${params.toString()}`,
      {
        cache: "no-store",
        headers: traceId === undefined ? {} : { traceparent: upstreamTraceparent(traceId) },
        signal: AbortSignal.timeout(3000),
      },
    );
    // The Shell refused the request itself (4xx) or answered outside its contract: a defect, not an outage that a
    // retry could heal, so it is a 502, never the 503 of a passing outage.
    const defect = (reason: string) => {
      storefrontRuntime.runSync(Effect.logError("[AKROS] order e-mail status", reason));
      return Response.json({ message: t.unavailable }, { status: 502 });
    };
    if (upstream.status >= 400 && upstream.status < 500) {
      return defect(`dispatcher HTTP ${upstream.status}`);
    }
    if (!upstream.ok) {
      throw new Error(`dispatcher HTTP ${upstream.status}`);
    }
    const body: unknown = await upstream.json();
    const since = orderEmailsSince(body);
    if (Option.isNone(since)) {
      return defect("dispatcher response without orderEmailsSince");
    }
    const deliveries = Option.match(receiptRows(body), {
      onNone: () => [],
      onSome: (envelope) =>
        envelope.deliveries.flatMap((row) => Option.toArray(decodeReceipt(row))),
    });
    // enabled: false is definite: this shop's orders get no e-mails, so there is nothing to wait for.
    return Response.json(
      { deliveries, enabled: since.value.orderEmailsSince !== null },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    storefrontRuntime.runSync(
      Effect.logError("[AKROS] order e-mail status", isError(error) ? error.message : "failed"),
    );
    return Response.json({ message: t.unavailable }, { status: 503 });
  }
};
