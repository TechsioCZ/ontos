import { Option, Schema } from "effect";
import { createOperation } from "@ontos/storefront-runtime";
import {
  StorefrontWithdrawalRequestSchema,
  StorefrontWithdrawalResultSchema,
} from "@app/merchandise-storefront-contracts/withdrawal";
import "server-only";
import { portalCookie } from "@/ontos/account";
import { staffShopper, storefrontAction } from "@/ontos/gateway";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { storefrontRuntime } from "@/ontos/runtime";

const noStore = { "cache-control": "no-store" };

export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const decoded = Schema.decodeUnknownOption(StorefrontWithdrawalRequestSchema)(
      await jsonBody(request, t, lifetime),
    );
    if (Option.isNone(decoded)) {
      throw new RequestError(400, t.server.withdrawal.invalid);
    }
    const withdrawal = decoded.value;
    const payload = { ...withdrawal, requestId: String(withdrawal.requestId) };
    // The same declaration (same requestId) keeps its Idempotency-Key, so a retry recovers the existing receipt.
    const raw = await storefrontAction(
      "/withdrawals",
      payload,
      `sf-withdrawal-${payload.requestId}`,
      {
        operation: lifetime,
        shopper: staffShopper(portalCookie(request.headers.get("cookie")), requestOrigin(request)),
      },
    );
    const result = Option.flatMap(
      Schema.decodeUnknownOption(StorefrontWithdrawalResultSchema)(raw),
      Schema.encodeUnknownOption(StorefrontWithdrawalResultSchema),
    );
    if (Option.isNone(result)) {
      return Response.json(
        { message: t.server.withdrawal.unconfirmed },
        { headers: noStore, status: 503 },
      );
    }
    if (result.value.outcome === "NOT_VERIFIED") {
      return Response.json(
        { code: "NOT_VERIFIED", message: t.server.withdrawal.notVerified },
        { headers: noStore, status: 422 },
      );
    }
    return Response.json(result.value, { headers: noStore });
  } catch (error) {
    return problem(error, t.server.withdrawal.unconfirmed, new Headers(noStore));
  } finally {
    lifetime.dispose();
  }
};
