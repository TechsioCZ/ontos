import { Data, Effect, Layer, Option, Predicate, Result, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

/**
 * N1's OntOS transport as tests see it: the Shell's token endpoint, the governed Storefront API routes answered as
 * the edge answers them, and the owner doubles behind them (`src/ontos/edge.ts`).
 */
export const TOKEN_PATH = "/shell-super-app-api/auth/oauth2/token";
/**
 * Where the in-process owner doubles take owner requests as relay requests (`{ owner, path, method, body }`). It is no
 * OntOS route: the edge has no relay; the governed-route doubles translate each route to its owner requests here.
 */
export const OWNER_DOUBLE_PATH = "/owner-double/owner-requests";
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

export const isRelay = (request: Request) => new URL(request.url).pathname === OWNER_DOUBLE_PATH;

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

const IDEMPOTENCY_KEY = "idempotency-key";
const RETRY_AFTER = "retry-after";
/** A Request's Idempotency-Key, absent when it states none. */
const idempotencyKeyOf = (request: Request) =>
  Option.getOrUndefined(Option.fromNullishOr(request.headers.get(IDEMPOTENCY_KEY)));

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

/** The Commerce Portal realm operation the edge calls for each demo portal route (`portal-realm.ts`). */
const PORTAL_REALM = "commerce-customer-context";
const REALM = "/api/portal-auth";
const portalRealmRoutes = new Map<string, readonly [method: string, path: string]>([
  ["DELETE /portal-sessions/current", ["POST", `${REALM}/sign-out`]],
  ["GET /portal-account", ["GET", `${REALM}/customer-account`]],
  ["GET /portal-account/addresses", ["GET", `${REALM}/customer-address-book`]],
  ["GET /portal-account/consent", ["GET", `${REALM}/customer-consent`]],
  ["GET /portal-account/enrollment", ["GET", `${REALM}/enrollment/current`]],
  ["GET /portal-account/profile", ["GET", `${REALM}/customer-profile`]],
  ["POST /customer-enrollments", ["POST", `${REALM}/enrollment/start`]],
  ["POST /email-verification-requests", ["POST", `${REALM}/send-verification-email`]],
  ["POST /email-verifications", ["GET", `${REALM}/verify-email`]],
  ["POST /password-reset-requests", ["POST", `${REALM}/request-password-reset`]],
  ["POST /password-resets", ["POST", `${REALM}/reset-password`]],
  ["POST /portal-account/address-book/commands", ["POST", `${REALM}/customer-address-book`]],
  ["POST /portal-account/catalog-page-prices", ["POST", `${REALM}/catalog-page-prices`]],
  ["POST /portal-account/enrollment/restarts", ["POST", `${REALM}/enrollment/current/restart`]],
  ["POST /portal-account/enrollment/resumptions", ["POST", `${REALM}/enrollment/current/resume`]],
  ["POST /portal-sessions", ["POST", `${REALM}/sign-in/email`]],
  ["PUT /portal-account/consent", ["POST", `${REALM}/customer-consent`]],
  ["PUT /portal-account/password", ["POST", `${REALM}/change-password`]],
  ["PUT /portal-account/profile", ["POST", `${REALM}/customer-profile`]],
]);
const SIGN_IN = "POST /portal-sessions";
const SIGN_OUT = "DELETE /portal-sessions/current";
const ADDRESSES = "GET /portal-account/addresses";
const ENROLLMENT_START = "POST /customer-enrollments";

export const routeOf = (request: Request) =>
  `${request.method} ${new URL(request.url).pathname.slice(STOREFRONT_API_PATH.length)}`;
const TokenBodySchema = Schema.Struct({ token: Schema.String });
const decodeJsonText = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** The realm call the edge makes for a demo portal route, as the realm receives it; none for any other request. */
export const portalOwnerCall = async (request: Request): Promise<OwnerCall | undefined> => {
  const realm = portalRealmRoutes.get(routeOf(request));
  if (realm === undefined) {
    return undefined;
  }
  const [method, path] = realm;
  const text = ["GET", "DELETE"].includes(request.method) ? "" : await request.clone().text();
  const body = Option.getOrUndefined(decodeJsonText(text));
  // E-mail verification is the realm's GET of the e-mail link: the credential travels in its query.
  const verification = path.endsWith("/verify-email")
    ? `?${new URLSearchParams({ token: Schema.decodeUnknownSync(TokenBodySchema)(body).token }).toString()}`
    : "";
  return {
    ...besideOf(request),
    idempotencyKey: idempotencyKeyOf(request),
    method,
    owner: PORTAL_REALM,
    path: `${path}${verification}`,
    query: verification === "" ? body : Option.getOrUndefined(Option.none()),
    readName: readNameOf(path),
  };
};

const PortalProblemSchema = Schema.Struct({ code: Schema.optionalKey(Schema.String) });
const RealmRefSchema = Schema.Struct({ resourceId: Schema.String });
const RealmAddressBookSchema = Schema.Struct({
  addresses: Schema.Array(
    Schema.Struct({
      label: Schema.optionalKey(Schema.String),
      origin: Schema.Struct({
        kind: Schema.String,
        postalAddress: Schema.optionalKey(Schema.Json),
      }),
      purposes: Schema.Array(Schema.String),
      revision: Schema.Number,
      savedAddressRef: RealmRefSchema,
    }),
  ),
  defaults: Schema.Struct({
    billing: Schema.optionalKey(RealmRefSchema),
    delivery: Schema.optionalKey(RealmRefSchema),
    revision: Schema.Number,
  }),
});
const RealmStartedSchema = Schema.Struct({
  attempt: Schema.Struct({
    portalEnrollmentAttemptId: Schema.String,
    revision: Schema.Number,
    state: Schema.String,
  }),
  outcome: Schema.String,
});

/** The public code of a realm `403`, as `forbiddenCause` of `api/ingress/portal-realm.ts` states it. */
const forbiddenCodes = new Map([
  ["account_disabled", "PORTAL_ACCOUNT_DISABLED"],
  ["enrollment_rejected", "ACTION_PERMISSION_DENIED"],
  ["origin_not_trusted", "ORIGIN_NOT_ALLOWED"],
  ["session_limit_reached", "PORTAL_SESSION_LIMIT_REACHED"],
  ["verification_required", "PORTAL_EMAIL_UNVERIFIED"],
]);

const invalidCode = (route: string, code: string | undefined, change: boolean) => {
  if (code === "current_password_invalid") {
    return "PORTAL_CURRENT_PASSWORD_INVALID";
  }
  const link = route === "POST /password-resets" || route === "POST /email-verifications";
  if (link && code !== "invalid_request") {
    return "PORTAL_LINK_INVALID";
  }
  return change ? "ACTION_INVALID_INPUT" : "REQUEST_INVALID";
};

/** The public refusal code the edge answers for a realm refusal of a change, or of a read. */
const changeCodes = new Map([
  [409, "ACTION_REVISION_CONFLICT"],
  [422, "ACTION_INVALID_INPUT"],
  [429, "ACTION_RATE_LIMITED"],
]);
const readCodes = new Map([
  [409, "CUSTOMER_DATA_UNAVAILABLE"],
  [422, "REQUEST_INVALID"],
  [429, "REQUEST_LIMIT_EXCEEDED"],
]);

/** The public refusal code the edge answers for a realm refusal of this route (`api/ingress/portal-realm.ts`). */
const portalRefusalCode = (route: string, status: number, code: string | undefined) => {
  const change = !route.startsWith("GET ");
  if (status === 401) {
    if (route === SIGN_IN) {
      return "PORTAL_CREDENTIALS_INVALID";
    }
    return code === "session_expired" ? "CUSTOMER_SESSION_EXPIRED" : "CUSTOMER_SESSION_INVALID";
  }
  if (status === 403) {
    return forbiddenCodes.get(code ?? "") ?? "PROFILE_ACCESS_DENIED";
  }
  if (status === 400) {
    return invalidCode(route, code, change);
  }
  if (status === 404) {
    return code === "attempt_not_found"
      ? "CUSTOMER_ENROLLMENT_NOT_FOUND"
      : "AUTHORIZATION_UNAVAILABLE";
  }
  if (status >= 500) {
    return change ? "ACTION_SERVICE_UNAVAILABLE" : "CUSTOMER_DATA_UNAVAILABLE";
  }
  return (change ? changeCodes : readCodes).get(status) ?? "AUTHORIZATION_UNAVAILABLE";
};

/** An object without its absent members, as JSON states it. */
const present = (value: Readonly<Record<string, Schema.Json | undefined>>) =>
  Object.fromEntries(
    Object.entries(value).filter(([, member]) => member !== undefined && member !== null),
  );

/** The realm's own address book as the edge projects it: identifiers and postal text, never the realm's refs. */
const projectedAddressBook = (body: Schema.Json | undefined) => {
  const book = Schema.decodeUnknownSync(RealmAddressBookSchema)(body);
  return {
    addresses: book.addresses.map(({ label, origin, purposes, revision, savedAddressRef }) =>
      present({
        addressId: savedAddressRef.resourceId,
        label,
        postalAddress: origin.kind === "COMMERCE_ONLY" ? origin.postalAddress : null,
        purposes,
        revision,
        source: origin.kind === "PARTY_BACKED" ? "PARTY" : "STOREFRONT",
      }),
    ),
    defaults: present({
      billing: book.defaults.billing?.resourceId,
      delivery: book.defaults.delivery?.resourceId,
      revision: book.defaults.revision,
    }),
  };
};

/** The edge's statement of the realm's cookies and delay, ahead of its body. */
const portalHeaders = (response: Response) => {
  const headers = new Headers({ "content-type": "application/json" });
  const cookies = response.headers
    .getSetCookie()
    .filter((cookie) => /^(?:__Secure-)?commerce-portal\./u.test(cookie));
  if (cookies.length > 0) {
    headers.set("ontos-portal-set-cookies", JSON.stringify(cookies));
  }
  const retryAfter = response.headers.get(RETRY_AFTER);
  if (retryAfter !== null) {
    headers.set(RETRY_AFTER, retryAfter);
  }
  return headers;
};

/** The edge's public answer to a realm refusal. */
const portalRefusal = (
  route: string,
  response: Response,
  body: Schema.Json | undefined,
  headers: Headers,
) => {
  if (route === "GET /portal-account" && response.status === 401) {
    return Response.json({ state: "anonymous" }, { headers });
  }
  const problem = Option.getOrUndefined(Schema.decodeUnknownOption(PortalProblemSchema)(body));
  const code = portalRefusalCode(route, response.status, problem?.code);
  const statuses = new Map([
    ["ACTION_REVISION_CONFLICT", 409],
    ["AUTHORIZATION_UNAVAILABLE", 503],
    ["PORTAL_CREDENTIALS_INVALID", 401],
  ]);
  const status = statuses.get(code) ?? response.status;
  return Response.json({ code, status }, { headers, status });
};

/** The edge's public answer of a demo portal route to the realm's answer, with the realm's cookies. */
export const portalAnswer = async (route: string, response: Response): Promise<Response> => {
  const headers = portalHeaders(response);
  // An answer the edge passes on as the realm gave it streams on, as the edge's own answer does.
  if (response.ok && ![SIGN_OUT, ADDRESSES, ENROLLMENT_START].includes(route)) {
    return new Response(response.body, { headers, status: route === SIGN_IN ? 201 : 200 });
  }
  const body = Option.getOrUndefined(decodeJsonText(await response.text()));
  if (!response.ok) {
    return portalRefusal(route, response, body, headers);
  }
  if (route === SIGN_OUT) {
    return new Response(null, { headers, status: 204 });
  }
  if (route === ADDRESSES) {
    return Response.json(projectedAddressBook(body), { headers });
  }
  const started = Schema.decodeUnknownSync(RealmStartedSchema)(body);
  return Response.json(
    {
      attemptId: started.attempt.portalEnrollmentAttemptId,
      outcome: started.outcome,
      revision: started.attempt.revision,
      state: started.attempt.state,
    },
    { headers, status: started.outcome === "CREATED" ? 201 : 200 },
  );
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
  (hidden: { readonly code: string; readonly status: number }) =>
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
      : edgeProblem(503, "PRODUCT_DATA_UNAVAILABLE");
  };
const notPermitted = { code: "STOREFRONT_NOT_PERMITTED", status: 403 } as const;
const productHidden = { code: "PRODUCT_NOT_FOUND_OR_VISIBLE", status: 404 } as const;
const marketCatalogAnswer = readAnswer(notPermitted);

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
  idempotencyKey: call.idempotent === true ? idempotencyKeyOf(request) : undefined,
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
    `${STOREFRONT_API_PATH}/currency-aware/merchandise/records`,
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
  [`${STOREFRONT_API_PATH}/currency-aware/merchandise/customer-orders`, customerOrders],
  [`${STOREFRONT_API_PATH}/currency-aware/orders`, placeOrder],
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

/**
 * The owner calls among recorded requests, in order: a relay request, a demo portal route as the realm call the edge
 * makes for it, and a governed route as the owner calls it made; token requests are left out.
 */
export const ownerCalls = async (
  requests: readonly Request[],
  which: (owner: OwnerCall) => boolean = () => true,
): Promise<OwnerCall[]> => {
  const seen = new Map<string, number>();
  const fingerprints = await Promise.all(requests.map(fingerprintOf));
  // A relay request is its owner call; a demo portal route is the realm call the edge makes for it.
  const relayed = await Promise.all(
    requests.map(async (request) => {
      if (isRelay(request)) {
        return [await ownerCallOf(request)];
      }
      const portal = await portalOwnerCall(request);
      return portal === undefined ? [] : [portal];
    }),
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
    const portal = await portalOwnerCall(request);
    if (portal !== undefined) {
      calls?.push(request.clone());
      return await portalAnswer(routeOf(request), await answer(portal, request));
    }
    if (pathname !== OWNER_DOUBLE_PATH) {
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
    [IDEMPOTENCY_KEY, owner.idempotencyKey ?? null],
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
    const portal = await portalOwnerCall(relay);
    if (portal !== undefined) {
      try {
        return await portalAnswer(routeOf(relay), await ownerAnswerOf(portal, answer, calls));
      } catch (error) {
        return Option.getOrThrowWith(edgeRefusalOf(error), () => error);
      }
    }
    if (pathname !== OWNER_DOUBLE_PATH) {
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
      OWNER_DOUBLE_PATH,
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

/** Asks an in-process double's relay route (`OWNER_DOUBLE_PATH`) for one owner call, as the relay was asked. */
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
    const response = await fetch(`${origin}${OWNER_DOUBLE_PATH}`, {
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
 * double's `OWNER_DOUBLE_PATH` route as relay requests, and the route answers as the edge does.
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
