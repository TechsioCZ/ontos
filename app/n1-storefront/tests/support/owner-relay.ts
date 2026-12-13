import { Data, Effect, Layer, Predicate, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

/**
 * N1's OntOS transport as tests see it: the Shell's token endpoint and the Storefront API edge's relay of owner
 * requests (`src/ontos/edge.ts`).
 */
export const TOKEN_PATH = "/shell-super-app-api/auth/oauth2/token";
export const RELAY_PATH = "/commerce-storefront-api-api/storefront-demo/v1/owner-requests";
export const TEST_ACCESS_TOKEN = "n1-test-access-token";

/** The client credentials N1 exchanges for its access token, as the environment states them. */
export const storefrontClientEnvironment = {
  ONTOS_STOREFRONT_CLIENT_ID: "n1-test-client",
  ONTOS_STOREFRONT_CLIENT_SECRET: "n1-test-client-secret",
} as const;

/** The same, as a parsed configuration's fields. */
export const storefrontClient = {
  clientId: storefrontClientEnvironment.ONTOS_STOREFRONT_CLIENT_ID,
  clientSecret: storefrontClientEnvironment.ONTOS_STOREFRONT_CLIENT_SECRET,
} as const;

export const tokenAnswer = (token = TEST_ACCESS_TOKEN) =>
  Response.json({ access_token: token, expires_in: 3600, token_type: "Bearer" });

const RelayedSchema = Schema.Struct({
  body: Schema.optionalKey(Schema.Json),
  idempotencyKey: Schema.optionalKey(Schema.String),
  method: Schema.String,
  owner: Schema.String,
  path: Schema.String,
});

/** One owner request N1 relayed, with what travelled beside it. */
export interface OwnerCall {
  readonly authorization: string | null;
  readonly cookie: string | null;
  readonly correlationId: string | null;
  readonly idempotencyKey: string | undefined;
  readonly method: string;
  readonly origin: string | null;
  readonly owner: string;
  readonly path: string;
  /** The owner request's JSON body: a read's request, an Action's payload. */
  readonly query: Schema.Json | undefined;
  /** For a read (`/reads/<name>`), its name. */
  readonly readName: string | undefined;
}

export const isRelay = (request: Request) => new URL(request.url).pathname === RELAY_PATH;

/** For a read (`/reads/<name>`), its name. */
const readNameOf = (path: string) =>
  path.startsWith("/reads/") ? path.slice("/reads/".length) : undefined;

/** What travels beside a relayed or governed request: the token, the shopper's session and origin, the correlation. */
const besideOf = (request: Request) => ({
  authorization: request.headers.get("authorization"),
  cookie: request.headers.get("ontos-customer-session"),
  correlationId: request.headers.get("x-correlation-id"),
  origin: request.headers.get("origin"),
});

export const ownerCallOf = async (request: Request): Promise<OwnerCall> => {
  const relayed = Schema.decodeUnknownSync(RelayedSchema)(await request.clone().json());
  return {
    ...besideOf(request),
    idempotencyKey: relayed.idempotencyKey,
    method: relayed.method,
    owner: relayed.owner,
    path: relayed.path,
    query: relayed.body,
    readName: readNameOf(relayed.path),
  };
};

/** The owner calls among recorded requests, in order; token requests are left out. */
export const ownerCalls = async (
  requests: readonly Request[],
  which: (owner: OwnerCall) => boolean = () => true,
): Promise<OwnerCall[]> => {
  const calls = await Promise.all(requests.filter(isRelay).map(ownerCallOf));
  return calls.filter(which);
};

/** The owner's answer as the edge relays it: its own body, its status and cookies stated ahead of it. */
export const relayedAnswer = (response: Response): Response => {
  const headers = new Headers({
    "content-type": "application/json",
    "ontos-owner-set-cookies": JSON.stringify(response.headers.getSetCookie()),
    "ontos-owner-status": String(response.status),
  });
  for (const [name, relayed] of [
    ["location", "ontos-owner-location"],
    ["retry-after", "ontos-owner-retry-after"],
    ["server-timing", "server-timing"],
  ] as const) {
    const value = response.headers.get(name);
    if (value !== null) {
      headers.set(relayed, value);
    }
  }
  return new Response(response.body, { headers });
};

/** Work Tasks' storefront inquiry Action, which the edge calls for `POST /storefront/v1/inquiries`. */
const INQUIRY_ACTION_PATH = "/work-tasks/actions/submit-storefront-inquiry";

/** The Storefront API's own routes (`/storefront/v1/...`), as the storefront calls them. */
export const STOREFRONT_API_PATH = "/commerce-storefront-api-api/storefront/v1";

const InquiryRouteSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  inquiry: Schema.Json,
  title: Schema.String,
});
const InquiryReceiptSchema = Schema.Struct({
  requestId: Schema.String,
  taskRef: Schema.Struct({ resourceId: Schema.String, tenantId: Schema.String }),
});
const OwnerProblemSchema = Schema.Struct({
  _tag: Schema.String,
  code: Schema.optionalKey(Schema.String),
});

const edgeProblem = (status: number, code: string) => Response.json({ code, status }, { status });

/** The edge's public answer to an owner's answer of a change, as `owner-outcome-mapping.ts` states it. */
const changeAnswer = async (response: Response): Promise<Response> => {
  const text = await response.text();
  if (response.ok) {
    const receipt = Schema.decodeUnknownOption(Schema.fromJsonString(InquiryReceiptSchema))(text);
    // The edge confirms only a task of the storefront's own Tenant.
    const tenant = process.env.ONTOS_STOREFRONT_TENANT_ID;
    return receipt._tag === "Some" &&
      (tenant === undefined || receipt.value.taskRef.tenantId === tenant)
      ? Response.json(
          { requestId: receipt.value.requestId, taskId: receipt.value.taskRef.resourceId },
          { status: 201 },
        )
      : edgeProblem(503, "ACTION_COMMIT_UNCONFIRMED");
  }
  const problem = Schema.decodeUnknownOption(Schema.fromJsonString(OwnerProblemSchema))(text);
  const tag = problem._tag === "Some" ? problem.value._tag : "";
  const code = problem._tag === "Some" ? problem.value.code : undefined;
  if (tag.endsWith("ForbiddenProblem")) {
    return edgeProblem(403, "ACTION_PERMISSION_DENIED");
  }
  if (tag.endsWith("AlreadyCommittedProblem")) {
    return edgeProblem(409, "ACTION_ALREADY_COMMITTED");
  }
  if (tag.endsWith("ConflictProblem") && code === "work_revision_conflict") {
    return edgeProblem(409, "ACTION_REVISION_CONFLICT");
  }
  return edgeProblem(503, "ACTION_COMMIT_UNCONFIRMED");
};

/** The owner call the edge makes for a governed route, or none for any other request. */
const governedOwnerCall = async (request: Request): Promise<OwnerCall | undefined> => {
  if (new URL(request.url).pathname !== `${STOREFRONT_API_PATH}/inquiries`) {
    return undefined;
  }
  const { inquiry, ...task } = Schema.decodeUnknownSync(InquiryRouteSchema, {
    onExcessProperty: "error",
  })(await request.clone().json());
  return {
    ...besideOf(request),
    idempotencyKey: request.headers.get("idempotency-key") ?? undefined,
    method: "POST",
    owner: "work-tasks",
    path: INQUIRY_ACTION_PATH,
    query: { ...task, storefrontInquiry: inquiry },
    readName: readNameOf(INQUIRY_ACTION_PATH),
  };
};

/**
 * A Shell `fetch` double whose owners answer as `answer` does: the token endpoint answers a token, each relayed owner
 * request reaches `answer` as the owner call, and its Response is relayed as the edge relays an owner's answer.
 */
export const relayFetch =
  (
    answer: (owner: OwnerCall, request: Request) => Response | Promise<Response>,
    calls?: Request[],
  ): typeof globalThis.fetch =>
  async (url, init) => {
    const request = new Request(url, init);
    const { pathname } = new URL(request.url);
    if (pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    const governed = await governedOwnerCall(request);
    if (governed !== undefined) {
      calls?.push(request.clone());
      return await changeAnswer(await answer(governed, request));
    }
    if (pathname !== RELAY_PATH) {
      return new Response(null, { status: 404 });
    }
    // Only owner requests are recorded: the token request is the Shell's.
    calls?.push(request.clone());
    return relayedAnswer(await answer(await ownerCallOf(request), request));
  };

/** Thrown by an owner double to have the edge refuse the relay itself, with this answer, instead of the owner. */
export class EdgeRefusal extends Data.TaggedError("EdgeRefusal")<{ readonly response: Response }> {}

/** Where the owner requests the edge relays are shown: `<OWNER_ORIGIN>/<owner><path>`. */
export const OWNER_ORIGIN = "https://owner.test";

/** The request the owner receives for one relayed owner call, as the edge sends it. */
export const ownerRequestOf = (owner: OwnerCall): Request => {
  const headers = new Headers({ "content-type": "application/json" });
  for (const [name, value] of [
    ["authorization", owner.authorization],
    ["cookie", owner.cookie],
    ["origin", owner.origin],
    ["idempotency-key", owner.idempotencyKey ?? null],
    ["x-correlation-id", owner.correlationId],
  ] as const) {
    if (value !== null) {
      headers.set(name, value);
    }
  }
  const init: RequestInit = { headers, method: owner.method };
  if (owner.query !== undefined) {
    init.body = JSON.stringify(owner.query);
  }
  return new Request(`${OWNER_ORIGIN}/${owner.owner}${owner.path}`, init);
};

/**
 * A Shell `fetch` double whose owners answer the requests they receive: each relayed owner call reaches `answer` as
 * the owner's own Request (recorded in `calls`), and its Response is relayed as the edge relays an owner's answer. An
 * owner that cannot be reached (`answer` rejects) is the edge's 503 refusal.
 */
export const ownerFetch =
  (
    answer: (request: Request) => Response | Promise<Response>,
    calls: Request[],
  ): typeof globalThis.fetch =>
  async (url, init) => {
    const relay = new Request(url, init);
    const { pathname } = new URL(relay.url);
    if (pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    const governed = await governedOwnerCall(relay);
    if (pathname !== RELAY_PATH && governed === undefined) {
      return new Response(null, { status: 404 });
    }
    const request = ownerRequestOf(governed ?? (await ownerCallOf(relay)));
    calls.push(request.clone());
    let response: Response;
    try {
      response = await answer(request);
    } catch (error) {
      if (Predicate.isTagged(error, "EdgeRefusal") && Predicate.hasProperty(error, "response")) {
        return Schema.decodeUnknownSync(Schema.instanceOf(Response))(error.response);
      }
      // The edge could not reach the owner: its own refusal, not an owner answer.
      return Response.json({ code: "AUTHORIZATION_UNAVAILABLE", status: 503 }, { status: 503 });
    }
    return governed === undefined ? relayedAnswer(response) : await changeAnswer(response);
  };

/** A Shell `fetch` double that answers the storefront's token request itself and every other request as `fetch` does. */
export const withAccessToken =
  (fetch: typeof globalThis.fetch): typeof globalThis.fetch =>
  async (input, init) =>
    new URL(new Request(input, init).url).pathname === TOKEN_PATH
      ? tokenAnswer()
      : await fetch(input, init);

/** The edge's statement of an owner answer, ahead of the owner's own body. */
export const ownerHead = (status = 200) => ({
  "content-type": "application/json",
  "ontos-owner-set-cookies": "[]",
  "ontos-owner-status": String(status),
});

const RelayedRead = Schema.Struct({
  body: Schema.Unknown,
  owner: Schema.String,
  path: Schema.String,
});

/**
 * An in-process Shell: the token endpoint, and the edge's relay handing each relayed owner read to `answer` as
 * `{ audience, query, readName }`. The answer's headers should state the owner's answer (`ownerHead`).
 */
export const ownerReadRoutes = <E, R>(
  answer: (read: {
    readonly audience: string;
    readonly query: unknown;
    readonly readName: string;
  }) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.mergeAll(
    HttpRouter.add(
      "POST",
      TOKEN_PATH,
      Effect.succeed(
        HttpServerResponse.jsonUnsafe({ access_token: TEST_ACCESS_TOKEN, expires_in: 3600 }),
      ),
    ),
    HttpRouter.add(
      "POST",
      RELAY_PATH,
      Effect.gen(function* relayedOwnerRead() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const relayed = yield* Schema.decodeUnknownEffect(RelayedRead)(yield* request.json);
        return yield* answer({
          audience: relayed.owner,
          query: relayed.body,
          readName: relayed.path.replace(/^\/reads\//u, ""),
        });
      }).pipe(Effect.orDie),
    ),
  );
