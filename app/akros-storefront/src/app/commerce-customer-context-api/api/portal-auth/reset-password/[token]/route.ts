import { Schema } from "effect";
import { passwordResetCookie, portalRequest } from "@/ontos/account";
import { requestOrigin } from "@/ontos/http";
import { DEFAULT_MARKET_LOCALE } from "@/ontos/market-locale";

const isResetPending = Schema.is(
  Schema.Struct({ outcome: Schema.Literal("PASSWORD_RESET_PENDING") }),
);

/**
 * Password mail links terminate here. The owner validates the token; a valid one moves into an HttpOnly
 * cookie, so it never appears in a page URL. Only the fixed same-origin landing page is returned.
 */
export const GET = async (
  request: Request,
  { params }: { params: Promise<{ token: string }> },
): Promise<Response> => {
  const { token } = await params;
  const origin = requestOrigin(request);
  let accepted = false;
  if (token.length <= 2048 && /^[\w.~-]+$/u.test(token)) {
    try {
      const response = await portalRequest(
        `/reset-password/${encodeURIComponent(token)}`,
        origin,
        null,
        undefined,
        undefined,
        { signal: request.signal },
      );
      if (response.ok) {
        accepted = isResetPending(await response.json());
      }
    } catch {
      // Provider details never enter the URL, page or logs; the form then reports the missing link.
      accepted = false;
    }
  }
  const headers = new Headers({
    "cache-control": "no-store",
    location: `${origin}/${DEFAULT_MARKET_LOCALE}/obnova-hesla`,
    pragma: "no-cache",
    "referrer-policy": "no-referrer",
  });
  headers.append("set-cookie", passwordResetCookie(origin, accepted ? token : null));
  return new Response(null, { headers, status: 303 });
};
