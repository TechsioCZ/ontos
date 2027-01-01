import "server-only";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { AKROS_ORIGIN, getBrandId } from "@/brand/market-policy";
import { hostname } from "./channel";
import { requestOrigin } from "./http";

const WWW_HOST = `www.${new URL(AKROS_ORIGIN).hostname}`;

const isPermanentRedirect = (status: number) => status === 301 || status === 308;

/**
 * Moves every `www.akros.cz` address to `https://akros.cz` in one redirect; any other host keeps its response. It takes
 * the response the shop already chose, so an address that has moved (a page without `/cs`, a legacy one) goes straight
 * to its final address on the apex, and any other keeps its path and query.
 */
export const onCanonicalHost = (request: NextRequest, response: NextResponse): NextResponse => {
  const host = hostname(request.headers.get("host") ?? request.nextUrl.host);
  if (getBrandId() !== "akros" || host !== WWW_HOST) {
    return response;
  }
  const location = response.headers.get("location");
  const target = location === null ? request.nextUrl : new URL(location, requestOrigin(request));
  if (location !== null && hostname(target.host) !== WWW_HOST) {
    return response;
  }
  // Joined as text: a path like `//evil.com` resolved as a URL would name another host.
  const address = `${AKROS_ORIGIN}${target.pathname}${target.search}`;
  if (location !== null && !isPermanentRedirect(response.status)) {
    // A temporary redirect (a credential in the query) keeps its status and its no-store headers.
    response.headers.set("location", address);
    return response;
  }
  // A 301 lets a client repeat a POST as a GET without its body; a 308 does not.
  const status = request.method === "GET" || request.method === "HEAD" ? 301 : 308;
  return NextResponse.redirect(address, status);
};
