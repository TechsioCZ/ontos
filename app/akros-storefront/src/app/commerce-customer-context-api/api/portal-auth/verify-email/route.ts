import { Schema } from "effect";
import { portalRequest } from "@/ontos/account";
import { requestOrigin } from "@/ontos/http";

const isVerificationCompleted = Schema.is(
  Schema.Struct({ outcome: Schema.Literal("EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT") }),
);
const isReconciliationRequired = Schema.is(
  Schema.Struct({ outcome: Schema.Literal("ACCOUNT_RECOVERY_RECONCILIATION_REQUIRED") }),
);

/** Mail links terminate here; the typed owner recovery route alone may consume their token. */
export const GET = async (request: Request): Promise<Response> => {
  const url = new URL(request.url);
  const tokens = url.searchParams.getAll("token");
  const [token] = tokens;
  let status = "neplatne";
  if (tokens.length === 1 && token && token.length <= 2048) {
    try {
      // Do not relay callbackURL or browser cookies. Verification grants no session, and the
      // fixed, same-origin landing prevents an email link from becoming an open redirect.
      const response = await portalRequest(
        `/verify-email?${new URLSearchParams({ token })}`,
        requestOrigin(request),
        null,
        undefined,
        undefined,
        { signal: request.signal },
      );
      if (response.ok) {
        const result: unknown = await response.json();
        if (isVerificationCompleted(result)) {
          status = "overeno";
        } else {
          status = isReconciliationRequired(result) ? "podpora" : "nedostupne";
        }
      } else if (response.status === 429) {
        status = "limit";
      } else if (response.status !== 400) {
        status = "nedostupne";
      }
    } catch {
      // Provider details and credentials never enter the URL, page or logs.
      status = "nedostupne";
    }
  }
  return new Response(null, {
    headers: {
      "cache-control": "no-store",
      location: `${requestOrigin(request)}/overeni-emailu?${new URLSearchParams({ stav: status })}`,
      pragma: "no-cache",
      "referrer-policy": "no-referrer",
    },
    status: 303,
  });
};
