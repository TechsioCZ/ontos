import { Option, Schema } from "effect";
import { vi } from "vitest";

/**
 * The storefront's OntOS transport as tests see it: the Shell's token endpoint and the Storefront API edge's relay of
 * owner requests (`src/ontos/gateway.ts`).
 */
export const TOKEN_PATH = "/shell-super-app-api/auth/oauth2/token";
export const RELAY_PATH = "/commerce-storefront-api-api/storefront-demo/v1/owner-requests";
export const TEST_ACCESS_TOKEN = "storefront-test-access-token";

/** The client credentials the storefront exchanges for its access token. */
export const stubStorefrontClient = (clientId = "storefront-test-client") => {
  vi.stubEnv("ONTOS_STOREFRONT_CLIENT_ID", clientId);
  vi.stubEnv("ONTOS_STOREFRONT_CLIENT_SECRET", "storefront-test-secret");
};

export const tokenAnswer = (token = TEST_ACCESS_TOKEN) =>
  Response.json({ access_token: token, expires_in: 3600, token_type: "Bearer" });

const RelayedSchema = Schema.Struct({
  body: Schema.optionalKey(Schema.Json),
  idempotencyKey: Schema.optionalKey(Schema.String),
  method: Schema.Literals(["GET", "POST"]),
  owner: Schema.String,
  path: Schema.String,
});

/** One owner request the storefront relayed, with what travelled beside it. */
export interface RelayedRequest {
  readonly authorization: string | null;
  readonly body: Schema.Json | undefined;
  readonly cookie: string | null;
  readonly idempotencyKey: string | undefined;
  readonly method: "GET" | "POST";
  readonly origin: string | null;
  readonly owner: string;
  readonly path: string;
  /** For a read (`/reads/<name>`), its name. */
  readonly readName: string | undefined;
}

export const relayedRequest = async (request: Request): Promise<RelayedRequest> => {
  const relayed = Schema.decodeUnknownSync(RelayedSchema, { onExcessProperty: "error" })(
    await request.json(),
  );
  return {
    authorization: request.headers.get("authorization"),
    body: relayed.body,
    cookie: request.headers.get("ontos-customer-session"),
    idempotencyKey: relayed.idempotencyKey,
    method: relayed.method,
    origin: request.headers.get("origin"),
    owner: relayed.owner,
    path: relayed.path,
    readName: relayed.path.startsWith("/reads/") ? relayed.path.slice("/reads/".length) : undefined,
  };
};

/** The owner's answer as the edge relays it: its own body, its status and cookies stated ahead of it. */
export const ownerAnswer = (
  body: Schema.Json | undefined,
  {
    setCookies = [],
    status = 200,
  }: { readonly setCookies?: readonly string[]; readonly status?: number } = {},
) =>
  new Response(body === undefined ? "" : JSON.stringify(body), {
    headers: {
      "cache-control": "no-store",
      "content-type": "application/json",
      "ontos-owner-set-cookies": JSON.stringify(setCookies),
      "ontos-owner-status": String(status),
    },
  });

/**
 * A Shell double: the token endpoint answers a token, every relayed owner request goes to `answer`, anything else is
 * a 404.
 */
export const ownerRelay =
  (answer: (relayed: RelayedRequest, request: Request) => Response | Promise<Response>) =>
  async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    if (pathname !== RELAY_PATH) {
      return new Response(null, { status: 404 });
    }
    return await answer(await relayedRequest(request), request);
  };

/** One owner request as the owner sees it: a read (`readName`, `query`), an Action or a portal realm request. */
export interface OwnerCall extends RelayedRequest {
  /** The read's request, as the storefront stated it; for an Action or a portal request, its body. */
  readonly query: Schema.Json | undefined;
}

/** The owner's answer as the edge relays it: its status, its JSON body and its cookies. */
export const relayedAnswer = async (response: Response) => {
  const text = await response.text();
  // An answer that is not JSON (truncated, empty) reaches the storefront without a body, as the edge relays it.
  const body = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(text),
  );
  return ownerAnswer(body, {
    setCookies: response.headers.getSetCookie(),
    status: response.status,
  });
};

/**
 * A Shell double whose owners answer as `answer` does: the token endpoint answers a token and every relayed owner
 * request reaches `answer` as the owner call; its Response is the owner's answer, relayed as the edge relays it.
 */
export const ownerDouble = (
  answer: (owner: OwnerCall, request: Request) => Response | Promise<Response>,
) =>
  ownerRelay(
    async (relayed, request) =>
      await relayedAnswer(await answer({ ...relayed, query: relayed.body }, request)),
  );

/** The owner calls among recorded Shell requests, in order; the token requests are left out. */
export const relayedCalls = async (
  requests: readonly Request[],
  which: (owner: OwnerCall) => boolean = () => true,
): Promise<OwnerCall[]> => {
  const calls = await Promise.all(
    requests
      .filter((request) => new URL(request.url).pathname === RELAY_PATH)
      .map(async (request) => {
        const relayed = await relayedRequest(request.clone());
        return { ...relayed, query: relayed.body };
      }),
  );
  return calls.filter(which);
};

/** A Shell double that answers the token endpoint itself and every other request as `answer` does. */
export const withAccessToken =
  (answer: (request: Request) => Response | Promise<Response>) =>
  async (request: Request): Promise<Response> =>
    new URL(request.url).pathname === TOKEN_PATH ? tokenAnswer() : await answer(request);
