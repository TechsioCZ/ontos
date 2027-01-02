import "server-only";
import { Console, Schema } from "effect";
import {
  createOperation,
  INGRESS_BYTES,
  isOperationError,
  readJson,
} from "@ontos/storefront-runtime";
import type { Operation, OperationFailure } from "@ontos/storefront-runtime";
import { dictionaryFor } from "@/i18n";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";
import { hasSeveralMarkets } from "@/brand/market-policy";
import { STAFF_SESSION_HEADER, staffSessionId } from "@/lib/staff-session";
import { MARKET_LOCALE_HEADER } from "./market-locale";
import { storefrontRuntime } from "./runtime";

const isJsonObject = Schema.is(Schema.JsonObject);
const isError = Schema.is(Schema.instanceOf(Error));

type RequestStatus = 400 | 401 | 403 | 404 | 409 | 413 | 415;

/** A request the BFF refuses on its own (not an OntOS outage): sent back with its own status. */
export class RequestError extends Error {
  override readonly name = "RequestError";
  readonly status: RequestStatus;
  /** An owner's issue code the browser explains in its own words (`MARKET_UNAVAILABLE`). */
  readonly issue: string | undefined;

  constructor(status: RequestStatus, message: string, issue?: string) {
    super(message);
    this.status = status;
    this.issue = issue;
  }
}
const isRequestError = Schema.is(Schema.instanceOf(RequestError));
/**
 * The public origin the browser addressed. A standalone Next server behind a proxy builds `request.url` from the
 * address it listens on (https://0.0.0.0:3070 on Zerops), so the origin comes from the forwarded protocol and the
 * Host header, which the browser sets and the Zerops router routes by.
 */
export const requestOrigin = (request: Request) => {
  const url = new URL(request.url);
  const forwarded = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() ?? "";
  const protocol = forwarded === "" ? url.protocol.slice(0, -1) : forwarded;
  return `${protocol}://${request.headers.get("host") ?? url.host}`;
};
/**
 * Dictionary of a market locale for server messages. AKROS speaks Czech. In ŠroubShop no locale (a request without the
 * market header) keeps the Czech wording and an unknown one gets English. The locale only picks wording, never a market.
 */
export const localeDictionary = (locale: string | null | undefined): Dictionary =>
  hasSeveralMarkets() && locale !== undefined && locale !== null && locale !== ""
    ? dictionaryFor(locale)
    : cs;
/** Dictionary for the messages of this request: the browser sends the market locale with every API call. */
export const requestDictionary = (request: Request): Dictionary =>
  localeDictionary(request.headers.get(MARKET_LOCALE_HEADER));
/** A JSON request of this shop's own pages. */
export const guardTransport = (request: Request, t: Dictionary = requestDictionary(request)) => {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== "" && origin !== requestOrigin(request)) {
    throw new RequestError(403, t.server.request.foreignOrigin);
  }
  if (request.headers.get("content-type")?.startsWith("application/json") !== true) {
    throw new RequestError(415, t.server.request.invalidFormat);
  }
  if (Number(request.headers.get("content-length") ?? 0) > 100_000) {
    throw new RequestError(413, t.server.request.tooLarge);
  }
};
/**
 * `guardTransport`, and the page that sent it still shows who the browser is signed in as: a tab left open from another
 * staff session, or from before one, never writes as the customer that session acts for.
 */
export const guard = (request: Request, t: Dictionary = requestDictionary(request)) => {
  guardTransport(request, t);
  const shown = request.headers.get(STAFF_SESSION_HEADER) ?? "";
  if (shown !== staffSessionId(request.headers.get("cookie"))) {
    throw new RequestError(409, t.server.request.staffSessionChanged);
  }
};
/** The byte/JSON boundary accepts every JSON value; each endpoint owns its payload shape. */
export const jsonValue = async (
  request: Request,
  t: Dictionary = requestDictionary(request),
  holder?: Operation,
) => {
  const operation =
    holder ?? (await storefrontRuntime.runPromise(createOperation({ signal: request.signal })));
  try {
    return await storefrontRuntime.runPromise(
      readJson(request, { maxBytes: INGRESS_BYTES, operation }),
    );
  } catch (error) {
    if (isOperationError(error)) {
      if (error.kind === "body_oversize") {
        throw new RequestError(413, t.server.request.tooLarge);
      }
      throw error;
    }
    throw new RequestError(400, t.server.request.invalidFormat);
  } finally {
    if (holder === undefined) {
      operation.dispose();
    }
  }
};
/** Object-shaped endpoints reject scalar/array payloads without weakening the shared byte boundary. */
export const jsonBody = async (
  request: Request,
  t: Dictionary = requestDictionary(request),
  holder?: Operation,
) => {
  const value = await jsonValue(request, t, holder);
  if (!isJsonObject(value)) {
    throw new RequestError(400, t.server.request.invalidFormat);
  }
  return value;
};

const statusByOperationFailure = {
  body_oversize: 502,
  cancelled: 499,
  deadline: 504,
  overloaded: 503,
} satisfies Record<OperationFailure, number>;
const noStore = { "cache-control": "no-store" };

/** `message`: the route's localized fallback text for a real OntOS failure (`t.server.outage.*`). */
export const problem = (
  cause: unknown,
  message: string,
  headers: HeadersInit = noStore,
  extra: Readonly<Record<string, Schema.Json | undefined>> = {},
) => {
  if (isRequestError(cause)) {
    const issues = cause.issue === undefined ? undefined : [{ code: cause.issue }];
    return Response.json(
      { ...extra, issues, message: cause.message },
      { headers, status: cause.status },
    );
  }
  if (isOperationError(cause)) {
    return Response.json(
      { ...extra, code: cause.kind, message },
      { headers, status: statusByOperationFailure[cause.kind] },
    );
  }
  storefrontRuntime.runSync(
    Console.error("[AKROS]", isError(cause) ? cause.message : "Request failed"),
  );
  return Response.json({ ...extra, message }, { headers, status: 503 });
};
