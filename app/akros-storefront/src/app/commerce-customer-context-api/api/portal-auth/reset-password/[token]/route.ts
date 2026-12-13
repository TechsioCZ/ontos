import { passwordResetCookie } from "@/ontos/account";
import { requestOrigin } from "@/ontos/http";
import { DEFAULT_MARKET_LOCALE } from "@/ontos/market-locale";

/**
 * Password mail links terminate here. A well-formed token moves into an HttpOnly cookie, so it never appears in a page
 * URL; the realm decides it once, when the new password is set with it. Only the fixed same-origin landing page is
 * returned.
 */
export const GET = async (
  request: Request,
  { params }: { params: Promise<{ token: string }> },
): Promise<Response> => {
  const { token } = await params;
  const origin = requestOrigin(request);
  const wellFormed = token.length <= 2048 && /^[\w.~-]+$/u.test(token);
  const headers = new Headers({
    "cache-control": "no-store",
    location: `${origin}/${DEFAULT_MARKET_LOCALE}/obnova-hesla`,
    pragma: "no-cache",
    "referrer-policy": "no-referrer",
  });
  headers.append("set-cookie", passwordResetCookie(origin, wellFormed ? token : null));
  return new Response(null, { headers, status: 303 });
};
