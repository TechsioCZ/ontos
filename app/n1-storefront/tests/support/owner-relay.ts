import { Data, Effect, Layer, Option, Predicate, Result, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

/**
 * N1's OntOS transport as tests see it: the Shell's token endpoint and the Storefront API edge's relay of owner
 * requests (`src/ontos/edge.ts`).
 */
export const TOKEN_PATH = "/shell-super-app-api/auth/oauth2/token";
export const RELAY_PATH = "/commerce-storefront-api-api/storefront-demo/v1/owner-requests";
export const TEST_ACCESS_TOKEN = "n1-test-access-token";
const CUSTOMER_SESSION_HEADER = "ontos-customer-session";
const CORRELATION_HEADER = "x-correlation-id";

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
  cookie: request.headers.get(CUSTOMER_SESSION_HEADER),
  correlationId: request.headers.get(CORRELATION_HEADER),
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
const COMMIT_UNCONFIRMED = "ACTION_COMMIT_UNCONFIRMED";
const SESSION_INVALID = "CUSTOMER_SESSION_INVALID";
const RECORDS_READ = "/reads/records";

/** The edge's public problem of an owner's refusal of a change, as `owner-outcome-mapping.ts` states it. */
const changeProblem = (text: string): Response => {
  const problem = Schema.decodeUnknownOption(Schema.fromJsonString(OwnerProblemSchema))(text);
  const tag = Option.match(problem, { onNone: () => "", onSome: (found) => found._tag });
  const code = Option.match(problem, { onNone: () => "", onSome: (found) => found.code ?? "" });
  if (tag.endsWith("ForbiddenProblem")) {
    return edgeProblem(403, "ACTION_PERMISSION_DENIED");
  }
  if (tag.endsWith("InvalidProblem")) {
    return edgeProblem(422, "ACTION_INVALID_INPUT");
  }
  if (tag.endsWith("AlreadyCommittedProblem")) {
    return edgeProblem(409, "ACTION_ALREADY_COMMITTED");
  }
  if (tag.endsWith("ConflictProblem") && code === "work_revision_conflict") {
    return edgeProblem(409, "ACTION_REVISION_CONFLICT");
  }
  return edgeProblem(503, COMMIT_UNCONFIRMED);
};

/** The edge's answer to Work Tasks' answer of an inquiry: only a task of the storefront's own Tenant confirms it. */
const inquiryAnswer = async (response: Response): Promise<Response> => {
  const text = await response.text();
  if (!response.ok) {
    return changeProblem(text);
  }
  const receipt = Schema.decodeUnknownOption(Schema.fromJsonString(InquiryReceiptSchema))(text);
  const tenant = process.env.ONTOS_STOREFRONT_TENANT_ID;
  return Option.match(receipt, {
    onNone: () => edgeProblem(503, COMMIT_UNCONFIRMED),
    onSome: ({ requestId, taskRef }) =>
      tenant === undefined || taskRef.tenantId === tenant
        ? Response.json({ requestId, taskId: taskRef.resourceId }, { status: 201 })
        : edgeProblem(503, COMMIT_UNCONFIRMED),
  });
};

const PlacedSchema = Schema.Struct({
  entityIds: Schema.Array(Schema.String),
  storefrontOrder: Schema.Struct({
    orderId: Schema.optionalKey(Schema.String),
    outcome: Schema.String,
  }),
});
const PlacedOrderSchema = Schema.Struct({ storefrontOrder: Schema.Json });
const ProposalSchema = Schema.Struct({ _tag: Schema.Literal("ActionProposalAccepted") });

/** The edge's answer to Merchandise's answer of an order: the order result, once the written records prove it. */
const orderAnswer = async (response: Response): Promise<Response> => {
  const text = await response.text();
  if (!response.ok) {
    return changeProblem(text);
  }
  if (Option.isSome(Schema.decodeUnknownOption(Schema.fromJsonString(ProposalSchema))(text))) {
    return edgeProblem(403, "ACTION_APPROVAL_REQUIRED");
  }
  const placed = Schema.decodeUnknownOption(Schema.fromJsonString(PlacedSchema))(text);
  const order = Schema.decodeUnknownOption(Schema.fromJsonString(PlacedOrderSchema))(text);
  if (Option.isNone(placed) || Option.isNone(order)) {
    return edgeProblem(503, COMMIT_UNCONFIRMED);
  }
  const { entityIds, storefrontOrder } = placed.value;
  const proven =
    storefrontOrder.outcome === "PLACED" || storefrontOrder.outcome === "REPLAYED"
      ? storefrontOrder.orderId !== undefined && entityIds.includes(storefrontOrder.orderId)
      : entityIds.length === 0 && storefrontOrder.orderId === undefined;
  return proven ? Response.json(order.value.storefrontOrder) : edgeProblem(503, COMMIT_UNCONFIRMED);
};

/** The edge's answer to an owner's answer of a read: the owner's body, or its refusal as the route states it. */
const readAnswer =
  (
    hidden: { readonly code: string; readonly status: number },
    unavailable = "PRODUCT_DATA_UNAVAILABLE",
  ) =>
  async (response: Response): Promise<Response> => {
    if (response.ok) {
      return new Response(await response.text(), {
        headers: { "content-type": "application/json" },
      });
    }
    if (response.status === 403 || response.status === 404) {
      return edgeProblem(hidden.status, hidden.code);
    }
    if (response.status === 400) {
      return edgeProblem(400, "REQUEST_INVALID");
    }
    return response.status === 429
      ? edgeProblem(429, "REQUEST_LIMIT_EXCEEDED")
      : edgeProblem(503, unavailable);
  };
const notPermitted = { code: "STOREFRONT_NOT_PERMITTED", status: 403 } as const;
const productHidden = { code: "PRODUCT_NOT_FOUND_OR_VISIBLE", status: 404 } as const;
const marketCatalogAnswer = readAnswer(notPermitted, "STOREFRONT_CONFIGURATION_UNAVAILABLE");

/** One owner request of a governed route, with what travelled beside the route. */
const governedCall = (
  request: Request,
  call: {
    readonly idempotent?: boolean;
    readonly method: string;
    readonly owner: string;
    readonly path: string;
    readonly query?: Schema.Json;
  },
): OwnerCall => ({
  ...besideOf(request),
  idempotencyKey:
    call.idempotent === true ? (request.headers.get("idempotency-key") ?? undefined) : undefined,
  method: call.method,
  owner: call.owner,
  path: call.path,
  query: call.query,
  readName: readNameOf(call.path),
});

type Ask = (owner: OwnerCall) => Promise<Response>;
type GovernedRoute = (request: Request, ask: Ask) => Promise<Response>;

const jsonOf = async (request: Request): Promise<Schema.Json> =>
  Schema.decodeUnknownSync(Schema.Json)(await request.clone().json());

const AccountSchema = Schema.Struct({
  account: Schema.Struct({ id: Schema.String, partyId: Schema.String }),
});

/** The account the portal realm admits for the session presented on the route, as the edge asks for it. */
const shopperAccount = async (request: Request, ask: Ask) => {
  if (request.headers.get(CUSTOMER_SESSION_HEADER) === null) {
    return Result.fail(edgeProblem(401, "CUSTOMER_SESSION_REQUIRED"));
  }
  const answer = await ask(
    governedCall(request, {
      method: "GET",
      owner: "commerce-customer-context",
      path: "/api/portal-auth/customer-account",
    }),
  );
  const account = answer.ok
    ? Schema.decodeUnknownOption(Schema.fromJsonString(AccountSchema))(await answer.text())
    : Option.none();
  return Option.match(account, {
    onNone: () => Result.fail(edgeProblem(401, SESSION_INVALID)),
    onSome: ({ account: proven }) => Result.succeed(proven),
  });
};

const OrderCommandSchema = Schema.Struct({
  command: Schema.Struct({
    customerAccountId: Schema.optionalKey(Schema.String),
    partyId: Schema.optionalKey(Schema.String),
  }),
});
const CatalogMediaRouteSchema = Schema.Struct({
  assetId: Schema.String,
  productId: Schema.String,
  rendition: Schema.String,
});

const customerOrders: GovernedRoute = async (request, ask) => {
  const shopper = await shopperAccount(request, ask);
  if (Result.isFailure(shopper)) {
    return shopper.failure;
  }
  const { searchParams } = new URL(request.url);
  const orderId = searchParams.get("orderId");
  const named = {
    customerAccountId: shopper.success.id,
    offset: Number(searchParams.get("offset") ?? "0"),
  };
  const lookup = orderId === null ? named : { ...named, orderId };
  return await readAnswer(notPermitted)(
    await ask(
      governedCall(request, {
        method: "POST",
        owner: "merchandise",
        path: RECORDS_READ,
        query: { view: { storefront: true, storefrontCustomerOrders: lookup } },
      }),
    ),
  );
};

const placeOrder: GovernedRoute = async (request, ask) => {
  const body = await jsonOf(request);
  const { command } = Option.getOrElse(
    Schema.decodeUnknownOption(OrderCommandSchema)(body),
    (): typeof OrderCommandSchema.Type => ({ command: {} }),
  );
  if (command.customerAccountId !== undefined || command.partyId !== undefined) {
    const shopper = await shopperAccount(request, ask);
    if (Result.isFailure(shopper)) {
      return shopper.failure;
    }
    if (
      command.customerAccountId !== shopper.success.id ||
      (command.partyId !== undefined && command.partyId !== shopper.success.partyId)
    ) {
      return edgeProblem(401, SESSION_INVALID);
    }
  }
  return await orderAnswer(
    await ask(
      governedCall(request, {
        idempotent: true,
        method: "POST",
        owner: "merchandise",
        path: "/merchandise/actions/place-storefront-order",
        query: body,
      }),
    ),
  );
};

const catalogMedia: GovernedRoute = async (request, ask) => {
  const { assetId, productId, rendition } = Schema.decodeUnknownSync(CatalogMediaRouteSchema)(
    await jsonOf(request),
  );
  return await readAnswer(productHidden)(
    await ask(
      governedCall(request, {
        method: "POST",
        owner: "catalog",
        path: "/reads/catalog-media-content",
        query: {
          assetId,
          productRef: {
            moduleId: "commerce.catalog",
            resourceId: productId,
            resourceType: "commerce.catalog.product",
            tenantId: process.env.ONTOS_STOREFRONT_TENANT_ID ?? "",
          },
          rendition,
        },
      }),
    ),
  );
};

/** The governed routes the storefront calls, each answered as the edge answers it from its owner requests. */
const governedRoutes = new Map<string, GovernedRoute>([
  [
    `${STOREFRONT_API_PATH}/inquiries`,
    async (request, ask) => {
      const { inquiry, ...task } = Schema.decodeUnknownSync(InquiryRouteSchema, {
        onExcessProperty: "error",
      })(await request.clone().json());
      return await inquiryAnswer(
        await ask(
          governedCall(request, {
            idempotent: true,
            method: "POST",
            owner: "work-tasks",
            path: INQUIRY_ACTION_PATH,
            query: { ...task, storefrontInquiry: inquiry },
          }),
        ),
      );
    },
  ],
  [
    `${STOREFRONT_API_PATH}/merchandise/records`,
    async (request, ask) =>
      await readAnswer(notPermitted)(
        await ask(
          governedCall(request, {
            method: "POST",
            owner: "merchandise",
            path: RECORDS_READ,
            query: await jsonOf(request),
          }),
        ),
      ),
  ],
  [
    `${STOREFRONT_API_PATH}/merchandise/media`,
    async (request, ask) =>
      await readAnswer(productHidden)(
        await ask(
          governedCall(request, {
            method: "POST",
            owner: "merchandise",
            path: "/reads/media",
            query: await jsonOf(request),
          }),
        ),
      ),
  ],
  [`${STOREFRONT_API_PATH}/merchandise/customer-orders`, customerOrders],
  [`${STOREFRONT_API_PATH}/orders`, placeOrder],
  [
    `${STOREFRONT_API_PATH}/catalog-reads/market-catalog`,
    async (request, ask) =>
      await marketCatalogAnswer(
        await ask(
          governedCall(request, {
            method: "POST",
            owner: "commerce-market-catalog",
            path: "/reads/current-market-catalog",
            query: await jsonOf(request),
          }),
        ),
      ),
  ],
  [`${STOREFRONT_API_PATH}/catalog-reads/media`, catalogMedia],
]);

/** Whether a request is one of the governed routes this double answers. */
export const isGoverned = (request: Request) => governedRoutes.has(new URL(request.url).pathname);

/** The owner calls each governed route request was answered with, by the request, so recorded requests can say. */
const governedOwnerCalls = new Map<string, OwnerCall[][]>();
const fingerprintOf = async (request: Request) =>
  `${request.method} ${request.url} ${await request.clone().text()}`;

/** The edge's own refusal an owner double asked for (`EdgeRefusal`), if `error` is one. */
const edgeRefusalOf = <Failure>(error: Failure): Option.Option<Response> =>
  Predicate.isTagged(error, "EdgeRefusal") && Predicate.hasProperty(error, "response")
    ? Option.some(Schema.decodeUnknownSync(Schema.instanceOf(Response))(error.response))
    : Option.none();

/**
 * A governed route as the edge answers it: its owner requests go to `send`, which answers as the owner does; an
 * `EdgeRefusal` there is the edge's own refusal of the route, answered as it is.
 */
const throughGoverned = async (request: Request, governed: GovernedRoute, send: Ask) => {
  const sent: OwnerCall[] = [];
  const key = await fingerprintOf(request);
  governedOwnerCalls.set(key, [...(governedOwnerCalls.get(key) ?? []), sent]);
  const refusals: Response[] = [];
  const answered = await governed(request, async (owner) => {
    sent.push(owner);
    try {
      return await send(owner);
    } catch (error) {
      const refusal = Option.getOrThrowWith(edgeRefusalOf(error), () => error);
      refusals.push(refusal);
      return refusal.clone();
    }
  });
  return refusals[0] ?? answered;
};

/** The owner calls among recorded requests, in order; token requests are left out. */
export const ownerCalls = async (
  requests: readonly Request[],
  which: (owner: OwnerCall) => boolean = () => true,
): Promise<OwnerCall[]> => {
  const seen = new Map<string, number>();
  const fingerprints = await Promise.all(requests.map(fingerprintOf));
  const relayed = await Promise.all(
    requests.map(async (request) => (isRelay(request) ? [await ownerCallOf(request)] : [])),
  );
  const calls = requests.flatMap((request, index) => {
    if (!isGoverned(request)) {
      return relayed[index] ?? [];
    }
    const key = fingerprints[index] ?? "";
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return governedOwnerCalls.get(key)?.[occurrence] ?? [];
  });
  return calls.filter(which);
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
    const governed = governedRoutes.get(pathname);
    if (governed !== undefined) {
      calls?.push(request.clone());
      return await throughGoverned(
        request,
        governed,
        async (owner) => await answer(owner, request),
      );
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

/** The owner's own answer to one owner call; an owner that cannot be reached is the edge's 503 refusal. */
const ownerAnswerOf = async (
  owner: OwnerCall,
  answer: (request: Request) => Response | Promise<Response>,
  calls: Request[],
): Promise<Response> => {
  const request = ownerRequestOf(owner);
  calls.push(request.clone());
  try {
    return await answer(request);
  } catch (error) {
    if (Option.isSome(edgeRefusalOf(error))) {
      throw error;
    }
    // The edge could not reach the owner: its own refusal, not an owner answer.
    throw new EdgeRefusal({
      response: Response.json({ code: "AUTHORIZATION_UNAVAILABLE", status: 503 }, { status: 503 }),
    });
  }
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
    const governed = governedRoutes.get(pathname);
    if (governed !== undefined) {
      return await throughGoverned(
        relay,
        governed,
        async (owner) => await ownerAnswerOf(owner, answer, calls),
      );
    }
    if (pathname !== RELAY_PATH) {
      return new Response(null, { status: 404 });
    }
    try {
      return relayedAnswer(await ownerAnswerOf(await ownerCallOf(relay), answer, calls));
    } catch (error) {
      return Option.getOrThrowWith(edgeRefusalOf(error), () => error);
    }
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

/** The owner's own answer behind a relay answer; an answer without the owner's status is the edge's own refusal. */
const ownerAnswerOfRelay = (response: Response): Response => {
  const status = response.headers.get("ontos-owner-status");
  if (status === null) {
    throw new EdgeRefusal({ response });
  }
  return new Response(response.body, {
    headers: { "content-type": "application/json" },
    status: Number(status),
  });
};

/** Asks an in-process double's relay route (`RELAY_PATH`) for one owner call, as the relay was asked. */
const askRelay =
  (origin: string, signal: AbortSignal): Ask =>
  async (owner) => {
    const headers = new Headers({ "content-type": "application/json" });
    for (const [name, value] of [
      ["authorization", owner.authorization],
      [CUSTOMER_SESSION_HEADER, owner.cookie],
      ["origin", owner.origin],
      [CORRELATION_HEADER, owner.correlationId],
    ] as const) {
      if (value !== null) {
        headers.set(name, value);
      }
    }
    const response = await fetch(`${origin}${RELAY_PATH}`, {
      body: JSON.stringify({
        body: owner.query,
        idempotencyKey: owner.idempotencyKey,
        method: owner.method,
        owner: owner.owner,
        path: owner.path,
      }),
      headers,
      method: "POST",
      signal,
    });
    return ownerAnswerOfRelay(response);
  };

/**
 * The governed routes for in-process doubles stated by their relay route: each route's owner requests reach the
 * double's `RELAY_PATH` route as relay requests, and the route answers as the edge does.
 */
const isRoutePath = (path: string): path is `/${string}` => path.startsWith("/");

const governedRelayRoute = (path: `/${string}`, governed: GovernedRoute) =>
  HttpRouter.add(
    path.endsWith("/customer-orders") ? "GET" : "POST",
    path,
    Effect.gen(function* governedRoute() {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.url, `http://${request.headers.host ?? "127.0.0.1"}`);
      const text = request.method === "GET" ? "" : yield* request.text;
      const init: RequestInit = { headers: request.headers, method: request.method };
      if (text !== "") {
        init.body = text;
      }
      const web = new Request(url, init);
      return HttpServerResponse.fromWeb(
        yield* Effect.promise(
          async (signal) => await throughGoverned(web, governed, askRelay(url.origin, signal)),
        ),
      );
    }).pipe(Effect.orDie),
  );

let governedRelay: Layer.Layer<never, never, HttpRouter.HttpRouter> = Layer.empty;
for (const [path, governed] of governedRoutes) {
  if (isRoutePath(path)) {
    governedRelay = Layer.merge(governedRelay, governedRelayRoute(path, governed));
  }
}
export const governedRelayRoutes = governedRelay;
