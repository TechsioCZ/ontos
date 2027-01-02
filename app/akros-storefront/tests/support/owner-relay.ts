import { akrosStorefrontKeyMayRead } from "@app/merchandise-storefront-contracts/storefront-records-access";
import { Option, Result, Schema } from "effect";
import { rstest } from "@rstest/core";

/**
 * The storefront's OntOS transport as tests see it: the Shell's token endpoint, the governed Storefront API routes
 * answered as the edge answers them, and the owner doubles behind them (`src/ontos/gateway.ts`).
 */
export const TOKEN_PATH = "/shell-super-app-api/auth/oauth2/token";
/**
 * Where the in-process owner doubles take owner requests as relay requests (`{ owner, path, method, body }`). It is no
 * OntOS route: the edge has no relay; the governed-route doubles translate each route to its owner requests here.
 */
export const OWNER_DOUBLE_PATH = "/owner-double/owner-requests";
export const TEST_ACCESS_TOKEN = "storefront-test-access-token";
const CUSTOMER_SESSION_HEADER = "ontos-customer-session";

/** The client credentials the storefront exchanges for its access token. */
export const stubStorefrontClient = (clientId = "storefront-test-client") => {
  rstest.stubEnv("ONTOS_STOREFRONT_CLIENT_ID", clientId);
  rstest.stubEnv("ONTOS_STOREFRONT_CLIENT_SECRET", "storefront-test-secret");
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

/** For a read (`/reads/<name>`), its name. */
const readNameOf = (path: string) =>
  path.startsWith("/reads/") ? path.slice("/reads/".length) : undefined;

export const relayedRequest = async (request: Request): Promise<RelayedRequest> => {
  const relayed = Schema.decodeUnknownSync(RelayedSchema, { onExcessProperty: "error" })(
    await request.json(),
  );
  return {
    authorization: request.headers.get("authorization"),
    body: relayed.body,
    cookie: request.headers.get(CUSTOMER_SESSION_HEADER),
    idempotencyKey: relayed.idempotencyKey,
    method: relayed.method,
    origin: request.headers.get("origin"),
    owner: relayed.owner,
    path: relayed.path,
    readName: readNameOf(relayed.path),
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

/** The owner's own Response, also when a double answered it in the relay's form (`ontos-owner-status`). */
const ownerResponse = (response: Response): Response => {
  const status = response.headers.get("ontos-owner-status");
  return status === null
    ? response
    : new Response(response.body, { headers: response.headers, status: Number(status) });
};

/** The Storefront API's own routes (`/storefront/v1/...`), as the storefront calls them. */
export const STOREFRONT_API_PATH = "/commerce-storefront-api-api/storefront/v1";

/** The portal realm's account read the edge makes to prove a governed route's shopper. */
export const PORTAL_ACCOUNT_PATH = "/api/portal-auth/customer-account";

/** The edge's public problem of a change its owner refused, as `owner-outcome-mapping.ts` states it. */
const changeProblem = (status: number) =>
  status === 403
    ? Response.json({ code: "ACTION_PERMISSION_DENIED", status: 403 }, { status: 403 })
    : Response.json({ code: "ACTION_COMMIT_UNCONFIRMED", status: 503 }, { status: 503 });

const InquiryRouteSchema = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  inquiry: Schema.Json,
  title: Schema.String,
});
const InquiryReceiptSchema = Schema.Struct({
  requestId: Schema.String,
  taskRef: Schema.Struct({ resourceId: Schema.String }),
});

/** One owner request as the edge sends it for a governed route, with what travelled beside it on the route. */
const ownerCallOf = (
  request: Request,
  call: Pick<RelayedRequest, "method" | "owner" | "path"> & {
    readonly body?: Schema.Json;
    readonly idempotent?: boolean;
  },
): RelayedRequest => ({
  authorization: request.headers.get("authorization"),
  body: call.body,
  cookie: request.headers.get(CUSTOMER_SESSION_HEADER),
  idempotencyKey:
    call.idempotent === true ? (request.headers.get("idempotency-key") ?? undefined) : undefined,
  method: call.method,
  origin: request.headers.get("origin"),
  owner: call.owner,
  path: call.path,
  readName: readNameOf(call.path),
});

type Ask = (owner: RelayedRequest) => Promise<Response>;
type GovernedRoute = (request: Request, ask: Ask) => Promise<Response>;

/** The owner requests each governed route request was answered with, by the request, so recorded requests can say. */
const governedOwnerCalls = new Map<string, RelayedRequest[][]>();
const fingerprintOf = async (request: Request) =>
  `${request.method} ${request.url} ${await request.clone().text()}`;

const CatalogMediaRouteSchema = Schema.Struct({
  assetId: Schema.String,
  productId: Schema.String,
  rendition: Schema.String,
});

/** The Tenant the edge reads a Catalog image in: the storefront's own, from its registration. */
export const STOREFRONT_TENANT_ID = "00000000-0000-4000-8000-000000000001";

/** The edge's public problem of a read its owner refused (`owner-json.ts` `ownerReadCause`). */
const readProblem = (
  status: number,
  hidden: { readonly code: string; readonly status: number },
) => {
  if (status === 403 || status === 404) {
    return Response.json(hidden, { status: hidden.status });
  }
  if (status === 400 || status === 429) {
    return Response.json(
      { code: status === 400 ? "REQUEST_INVALID" : "REQUEST_LIMIT_EXCEEDED", status },
      { status },
    );
  }
  return Response.json({ code: "PRODUCT_DATA_UNAVAILABLE", status: 503 }, { status: 503 });
};

const notPermitted = { code: "STOREFRONT_NOT_PERMITTED", status: 403 } as const;
const productHidden = { code: "PRODUCT_NOT_FOUND_OR_VISIBLE", status: 404 } as const;
const contentNotFound = { code: "CONTENT_NOT_FOUND", status: 404 } as const;

/** A read answered as its owner answered it, or as the edge's problem of the owner's refusal. */
const readAnswer = async (
  response: Response,
  hidden: typeof contentNotFound | typeof notPermitted | typeof productHidden,
) =>
  response.ok
    ? new Response(await response.text(), { headers: { "content-type": "application/json" } })
    : readProblem(response.status, hidden);

const jsonOf = async (request: Request): Promise<Schema.Json> =>
  Schema.decodeUnknownSync(Schema.Json)(await request.clone().json());

const AccountSchema = Schema.Struct({
  account: Schema.Struct({
    company: Schema.optionalKey(Schema.Struct({ partyId: Schema.optionalKey(Schema.String) })),
    id: Schema.String,
    partyId: Schema.String,
  }),
});

/** The account the portal realm admits for the session presented on the route, as the edge asks for it. */
const shopperAccount = async (request: Request, ask: Ask) => {
  if (request.headers.get(CUSTOMER_SESSION_HEADER) === null) {
    return Result.fail(
      Response.json({ code: "CUSTOMER_SESSION_REQUIRED", status: 401 }, { status: 401 }),
    );
  }
  const answer = await ask(
    ownerCallOf(request, {
      method: "GET",
      owner: "commerce-customer-context",
      path: PORTAL_ACCOUNT_PATH,
    }),
  );
  const account = answer.ok
    ? Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.fromJsonString(AccountSchema))(await answer.text()),
      )
    : undefined;
  return account === undefined
    ? Result.fail(Response.json({ code: "CUSTOMER_SESSION_INVALID", status: 401 }, { status: 401 }))
    : Result.succeed(account.account);
};

const decodeRecordsView = Schema.decodeUnknownOption(
  Schema.Struct({
    view: Schema.optionalKey(
      Schema.Struct({
        orderClientRequestId: Schema.optionalKey(Schema.Unknown),
        orderStatus: Schema.optionalKey(Schema.Unknown),
        storefront: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
);

const OrderCommandSchema = Schema.Struct({
  command: Schema.Struct({
    customerAccountId: Schema.optionalKey(Schema.String),
    partyId: Schema.optionalKey(Schema.String),
  }),
});
const PlacedSchema = Schema.Struct({ storefrontOrder: Schema.Json });

/**
 * The governed routes the storefront calls, each translated to the owner requests the edge sends and its answer back,
 * as the edge does: tests keep stating the owners' own behaviour.
 */
const governedRoutes = new Map<string, GovernedRoute>([
  [
    `${STOREFRONT_API_PATH}/inquiries`,
    async (request, ask) => {
      const { inquiry, ...task } = Schema.decodeUnknownSync(InquiryRouteSchema, {
        onExcessProperty: "error",
      })(await request.clone().json());
      const response = await ask(
        ownerCallOf(request, {
          body: { ...task, storefrontInquiry: inquiry },
          idempotent: true,
          method: "POST",
          owner: "work-tasks",
          path: "/work-tasks/actions/submit-storefront-inquiry",
        }),
      );
      if (!response.ok) {
        return changeProblem(response.status);
      }
      const receipt = Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.fromJsonString(InquiryReceiptSchema))(
          await response.text(),
        ),
      );
      return receipt === undefined
        ? changeProblem(503)
        : Response.json(
            { requestId: receipt.requestId, taskId: receipt.taskRef.resourceId },
            { status: 201 },
          );
    },
  ],
  [
    `${STOREFRONT_API_PATH}/currency-aware/merchandise/records`,
    async (request, ask) => {
      const body = await jsonOf(request);
      // This storefront's own key in the AKROS company, as Merchandise admits it before any owner data (records.read.ts):
      // a guest receipt or staff view is refused, as on a deployed storefront.
      if (!akrosStorefrontKeyMayRead(Option.getOrUndefined(decodeRecordsView(body))?.view)) {
        return readProblem(403, notPermitted);
      }
      return await readAnswer(
        await ask(
          ownerCallOf(request, {
            body,
            method: "POST",
            owner: "merchandise",
            path: "/reads/records",
          }),
        ),
        notPermitted,
      );
    },
  ],
  [
    `${STOREFRONT_API_PATH}/merchandise/media`,
    async (request, ask) =>
      await readAnswer(
        await ask(
          ownerCallOf(request, {
            body: await jsonOf(request),
            method: "POST",
            owner: "merchandise",
            path: "/reads/media",
          }),
        ),
        productHidden,
      ),
  ],
  [
    `${STOREFRONT_API_PATH}/merchandise/order-document`,
    async (request, ask) =>
      await readAnswer(
        await ask(
          ownerCallOf(request, {
            body: { orderDocument: await jsonOf(request) },
            method: "POST",
            owner: "merchandise",
            path: "/reads/media",
          }),
        ),
        contentNotFound,
      ),
  ],
  [
    `${STOREFRONT_API_PATH}/currency-aware/merchandise/customer-orders`,
    async (request, ask) => {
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
      return await readAnswer(
        await ask(
          ownerCallOf(request, {
            body: { view: { storefront: true, storefrontCustomerOrders: lookup } },
            method: "POST",
            owner: "merchandise",
            path: "/reads/records",
          }),
        ),
        notPermitted,
      );
    },
  ],
  [
    `${STOREFRONT_API_PATH}/merchandise/homepage-sections`,
    async (request, ask) => {
      const shopper =
        request.headers.get(CUSTOMER_SESSION_HEADER) === null
          ? undefined
          : await shopperAccount(request, ask);
      if (shopper !== undefined && Result.isFailure(shopper)) {
        return shopper.failure;
      }
      return await readAnswer(
        await ask(
          ownerCallOf(request, {
            body: {
              customer:
                shopper === undefined
                  ? { kind: "guest" }
                  : { customerAccountId: shopper.success.id, kind: "account" },
              domain: "akros-storefront",
              marketId: new URL(request.url).searchParams.get("marketId"),
            },
            method: "POST",
            owner: "merchandise",
            path: "/reads/resolved-homepage-sections",
          }),
        ),
        notPermitted,
      );
    },
  ],
  [
    `${STOREFRONT_API_PATH}/currency-aware/orders`,
    async (request, ask) => {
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
          (command.partyId !== undefined &&
            command.partyId !== shopper.success.partyId &&
            command.partyId !== shopper.success.company?.partyId)
        ) {
          return Response.json({ code: "CUSTOMER_SESSION_INVALID", status: 401 }, { status: 401 });
        }
      }
      const response = await ask(
        ownerCallOf(request, {
          body,
          idempotent: true,
          method: "POST",
          owner: "merchandise",
          path: "/merchandise/actions/place-storefront-order",
        }),
      );
      if (!response.ok) {
        return changeProblem(response.status);
      }
      const placed = Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.fromJsonString(PlacedSchema))(await response.text()),
      );
      return placed === undefined ? changeProblem(503) : Response.json(placed.storefrontOrder);
    },
  ],
  [
    `${STOREFRONT_API_PATH}/catalog-reads/market-catalog`,
    async (request, ask) => {
      const response = await ask(
        ownerCallOf(request, {
          body: await jsonOf(request),
          method: "POST",
          owner: "commerce-market-catalog",
          path: "/reads/current-market-catalog",
        }),
      );
      return response.ok
        ? await readAnswer(response, notPermitted)
        : readProblem(response.status, notPermitted);
    },
  ],
  [
    `${STOREFRONT_API_PATH}/catalog-reads/inventory-on-hand`,
    async (request, ask) => {
      const { customerConfigurationId, variantIds } = Schema.decodeUnknownSync(
        Schema.Struct({
          customerConfigurationId: Schema.String,
          variantIds: Schema.Array(Schema.String),
        }),
      )(await jsonOf(request));
      return await readAnswer(
        await ask(
          ownerCallOf(request, {
            body: {
              customerConfigurationId,
              variantRefs: variantIds.map((resourceId) => ({
                moduleId: "commerce.catalog",
                resourceId,
                resourceType: "commerce.catalog.variant",
                tenantId: STOREFRONT_TENANT_ID,
              })),
            },
            method: "POST",
            owner: "inventory",
            path: "/reads/catalog-variant-on-hand-page",
          }),
        ),
        notPermitted,
      );
    },
  ],
  [
    `${STOREFRONT_API_PATH}/catalog-reads/media`,
    async (request, ask) => {
      const { assetId, productId, rendition } = Schema.decodeUnknownSync(CatalogMediaRouteSchema)(
        await jsonOf(request),
      );
      return await readAnswer(
        await ask(
          ownerCallOf(request, {
            body: {
              assetId,
              productRef: {
                moduleId: "commerce.catalog",
                resourceId: productId,
                resourceType: "commerce.catalog.product",
                tenantId: STOREFRONT_TENANT_ID,
              },
              rendition,
            },
            method: "POST",
            owner: "catalog",
            path: "/reads/catalog-media-content",
          }),
        ),
        productHidden,
      );
    },
  ],
]);

/** Whether a request is one of the governed routes the owner doubles answer as the edge does (`ownerRelay`). */
export const isGovernedRoute = (request: Request) =>
  governedRoutes.has(new URL(request.url).pathname);

/**
 * A governed route as the edge answers it: its owner requests go to `send`. An owner's answer comes in the relay's
 * form (`ontos-owner-status`); a refusal without it is the edge's own (its boundary refused the route) and is the
 * route's answer as it is.
 */
const throughGoverned = async (
  request: Request,
  governed: GovernedRoute,
  send: (owner: RelayedRequest) => Promise<Response>,
) => {
  const refusals: Response[] = [];
  const sent: RelayedRequest[] = [];
  const key = await fingerprintOf(request);
  governedOwnerCalls.set(key, [...(governedOwnerCalls.get(key) ?? []), sent]);
  const answered = await governed(request, async (owner) => {
    sent.push(owner);
    const response = await send(owner);
    if (!response.ok && !response.headers.has("ontos-owner-status")) {
      refusals.push(response);
    }
    return ownerResponse(response);
  });
  return refusals[0] ?? answered;
};

/** The owner request of a governed route as a relay request, for doubles that state owners by relay requests. */
const relayRequestOf = (request: Request, owner: RelayedRequest) => {
  const headers = new Headers(request.headers);
  headers.delete("idempotency-key");
  headers.set("content-type", "application/json");
  return new Request(new URL(OWNER_DOUBLE_PATH, request.url), {
    body: JSON.stringify({
      body: owner.body,
      idempotencyKey: owner.idempotencyKey,
      method: owner.method,
      owner: owner.owner,
      path: owner.path,
    }),
    headers,
    method: "POST",
  });
};

/**
 * A governed route answered as the edge answers it, with its owner requests answered by `ask`: the portal realm's
 * account read as the caller states it, every other owner request as a relay request to `relay`.
 */
export const governedAnswer = async (
  request: Request,
  account: (request: Request) => Promise<Response>,
  relay: (request: Request) => Response | Promise<Response>,
): Promise<Response> => {
  const governed = governedRoutes.get(new URL(request.url).pathname);
  if (governed === undefined) {
    return new Response(null, { status: 404 });
  }
  return await throughGoverned(request, governed, async (owner) =>
    owner.path === PORTAL_ACCOUNT_PATH
      ? await account(request)
      : await relay(relayRequestOf(request, owner)),
  );
};

/**
 * A Shell double stated by relay requests (`relayedRequest`) that also answers the governed routes: each route's owner
 * requests reach `handler` as relay requests, and its answer goes back as the edge answers the route.
 */
export const viaGovernedRoutes =
  (handler: (request: Request) => Response | Promise<Response>) =>
  async (request: Request): Promise<Response> => {
    const governed = governedRoutes.get(new URL(request.url).pathname);
    return governed === undefined
      ? await handler(request)
      : await throughGoverned(
          request,
          governed,
          async (owner) => await handler(relayRequestOf(request, owner)),
        );
  };

/**
 * A Shell double: the token endpoint answers a token, every owner request (relayed or behind a governed route) goes to
 * `answer`, anything else is a 404.
 */
export const ownerRelay =
  (answer: (relayed: RelayedRequest, request: Request) => Response | Promise<Response>) =>
  async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    const governed = governedRoutes.get(pathname);
    if (governed !== undefined) {
      return await throughGoverned(
        request,
        governed,
        async (owner) => await answer(owner, request),
      );
    }
    if (pathname !== OWNER_DOUBLE_PATH) {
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

/** The owner calls among recorded Shell requests, in order, also behind governed routes; token requests are left out. */
export const relayedCalls = async (
  requests: readonly Request[],
  which: (owner: OwnerCall) => boolean = () => true,
): Promise<OwnerCall[]> => {
  const seen = new Map<string, number>();
  const fingerprints = await Promise.all(requests.map(fingerprintOf));
  const relayedOf = await Promise.all(
    requests.map(async (request) =>
      new URL(request.url).pathname === OWNER_DOUBLE_PATH
        ? [await relayedRequest(request.clone())]
        : [],
    ),
  );
  const calls = requests.flatMap((request, index) => {
    if (!governedRoutes.has(new URL(request.url).pathname)) {
      return relayedOf[index] ?? [];
    }
    const key = fingerprints[index] ?? "";
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    return governedOwnerCalls.get(key)?.[occurrence] ?? [];
  });
  return calls.map((relayed) => ({ ...relayed, query: relayed.body })).filter(which);
};

/**
 * A Shell double that answers the token endpoint itself and every other request as `answer` does; a governed route's
 * owner requests reach `answer` as relay requests (`viaGovernedRoutes`).
 */
export const withAccessToken =
  (answer: (request: Request) => Response | Promise<Response>) =>
  async (request: Request): Promise<Response> =>
    new URL(request.url).pathname === TOKEN_PATH
      ? tokenAnswer()
      : await viaGovernedRoutes(answer)(request);
