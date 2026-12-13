import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import type { StorefrontEndpoint } from '@app/commerce-storefront-api-contracts/annotations';
import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import type { StorefrontChannel } from '@app/commerce-storefront-api-contracts';
import { Config, Effect, Option, Schema, Struct } from 'effect';
import type { HttpApi, HttpApiGroup } from 'effect/http-api';

/**
 * What every route of the edge is handled with: the adapter form, the mandatory Channels and the owner capabilities one
 * request may call. The HttpApi definition states all three once (ADR-0037, decision 1); the table below is read from it.
 */
const ChannelRouteFormSchema = Schema.Literals(['customerAction', 'customerRead', 'publicAction', 'publicRead']);
export type ChannelRouteForm = typeof ChannelRouteFormSchema.Type;

interface ChannelRouteDeclaration {
  /**
   * `question` on a public read whose whole question is the strict JSON body of a `POST`, because it is free text a
   * customer typed (ADR-0037, decision 8, proposed). The request keeps nothing the caller sent beside the body: its
   * correlation id is generated and its trace starts anew, so the question never travels on in a header, a span or a
   * log line.
   */
  readonly body?: 'question';
  readonly channels: readonly StorefrontChannel[];
  readonly form: ChannelRouteForm;
  /**
   * The most owner attempts one request makes, where it calls a declared owner more than once, or only some of the
   * declared ones.
   */
  readonly ownerAttempts?: number;
  readonly ownerCalls: readonly string[];
}

type StorefrontGroups = typeof StorefrontApi extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;

/** The operation ids of one group, with the HTTP method of each: `<group>.<endpoint>`. */
type OperationsOf<Group> =
  Group extends HttpApiGroup.HttpApiGroup<infer Id, infer Endpoints, infer _TopLevel>
    ? Endpoints extends { readonly identifier: infer Name extends string; readonly method: infer Method }
      ? { readonly id: `${Id}.${Name}`; readonly method: Method }
      : never
    : never;

type Operation = OperationsOf<StorefrontGroups>;

/** `<group>.<endpoint>` of every operation the Storefront API defines, which the compiler reads from its definition. */
export type ChannelRouteKey = Operation['id'];

/** The operations that change something: every one that is not a `GET`, handled as `customerAction` or `publicAction`. */
export type ChangeRouteKey = Extract<Operation, { readonly method: 'DELETE' | 'PATCH' | 'POST' | 'PUT' }>['id'];

/** The operations that read: handled as `publicRead` or `customerRead`, as the definition's actors say. */
export type ReadRouteKey = Extract<Operation, { readonly method: 'GET' }>['id'];

/**
 * The operations that may be a question: a `POST`. The route's `body` says whether one is, and the handler form its
 * definition gives it holds the handler to that (`declaredRoute`).
 */
export type QuestionRouteKey = Extract<Operation, { readonly method: 'POST' }>['id'];

/*
 * The Product list scan. These are constants, not deployment configuration, because they decide what a page may reveal.
 */
/** The candidates of one page, whatever `limit` the storefront stated: as many as one Assortment listing answers. */
export const PRODUCT_SCAN_PAGE_SIZE = 50;
/** The most candidate pages one request examines. */
export const PRODUCT_SCAN_PAGE_BUDGET = 4;
/** Catalog is asked to summarize Products in multiples of this, as far as a page needs them. */
export const PRODUCT_SUMMARY_STEP = 5;
/** The most Products of one Catalog summary call, which assesses them together. */
export const PRODUCT_SUMMARY_BATCH_SIZE = 25;
/** One candidate page costs its Catalog and Assortment calls and, at most, one summary call per step of candidates. */
const productScanPageCalls = 2 + Math.ceil(PRODUCT_SCAN_PAGE_SIZE / PRODUCT_SUMMARY_STEP);

/** The most Products one Assortment listing decides, which is how a Content answer's named Products are asked. */
export const CONTENT_VISIBILITY_BATCH_SIZE = 50;
/** The most listings one Content request asks; a named Product beyond them is not shown. */
export const CONTENT_VISIBILITY_BATCH_BUDGET = 2;

/**
 * A Content read asks Assortment, for the Products it names, as often as its listings need: one call is the Content
 * read itself and the rest are the declared owner calls but one.
 */
const contentOwnerAttempts = (ownerCalls: number) => ownerCalls - 1 + CONTENT_VISIBILITY_BATCH_BUDGET;

/** The most Markets one Market list answers: Customer Context decides the display currency of each in its own call. */
export const STOREFRONT_MARKETS_BUDGET = 10;

/**
 * The routes that make more owner attempts than they declare owner calls, or fewer. The number is a budget of the edge,
 * not a fact of the definition, so it stays here; a route without an entry makes one attempt per declared owner call.
 */
const ownerAttemptsOf = {
  'contents.changes': contentOwnerAttempts,
  'contents.list': contentOwnerAttempts,
  'contents.product-read': contentOwnerAttempts,
  'contents.read': contentOwnerAttempts,
  'contents.variant-read': contentOwnerAttempts,
  /** The Market list asks for one display currency per Market, the last declared owner call. */
  'markets.list': (ownerCalls: number) => ownerCalls - 1 + STOREFRONT_MARKETS_BUDGET,
  /** The signed-in customer's subjects: Retail profiles for B2C, Counterparties for B2B, one owner read each. */
  'me.read': () => 2,
  'products.list': () => 1 + PRODUCT_SCAN_PAGE_BUDGET * productScanPageCalls,
} as const satisfies Partial<Record<ChannelRouteKey, (ownerCalls: number) => number>>;

const hasOwnerAttempts = Schema.is(Schema.Literals(Struct.keys(ownerAttemptsOf)));

/**
 * The form of a route follows from who calls it and its method: a guest reads or, with any other method than `GET`,
 * changes with the storefront's own credential; a customer reads or changes with a proven session.
 */
const formOf = ({ annotations, method }: StorefrontEndpoint): ChannelRouteForm => {
  if (annotations.audience.actors.some((actor) => actor === 'guest' || actor === 'portal')) {
    return annotations.errorCodes.includes('ACTION_IDEMPOTENCY_KEY_REQUIRED') ? 'publicAction' : 'publicRead';
  }
  return method === 'GET' ? 'customerRead' : 'customerAction';
};

/**
 * A public read sent as a `POST` is a question (ADR-0037, decision 8, proposed): the definition states it once, as a
 * guest endpoint with that method, and the boundary gate admits it only so.
 */
const bodyOf = (endpoint: StorefrontEndpoint, form: ChannelRouteForm) =>
  form === 'publicRead' && endpoint.method === 'POST' ? { body: 'question' as const } : {};
/** Whether a route of this form changes something: it states an Idempotency-Key and is forwarded once. */
export const isChangeForm = (form: ChannelRouteForm): boolean => form === 'customerAction' || form === 'publicAction';

const declarationOf = (endpoint: StorefrontEndpoint): ChannelRouteDeclaration => {
  const { audience, ownerOperations } = endpoint.annotations;
  const form = formOf(endpoint);
  const base = { ...bodyOf(endpoint, form), channels: audience.channels, form, ownerCalls: ownerOperations };
  return hasOwnerAttempts(endpoint.operationId)
    ? { ...base, ownerAttempts: ownerAttemptsOf[endpoint.operationId](ownerOperations.length) }
    : base;
};

type ChannelRouteTable = Readonly<Record<ChannelRouteKey, ChannelRouteDeclaration>>;

const { endpoints: definedEndpoints, gaps: undefinedEndpoints } = readStorefrontEndpoints(StorefrontApi);

const declarations = new Map(definedEndpoints.map((endpoint) => [endpoint.operationId, declarationOf(endpoint)]));

/** What the definition states for one route; a route of `ChannelRouteKey` that the definition lacks is a start-up error. */
const declared = (routeKey: ChannelRouteKey): ChannelRouteDeclaration =>
  Option.getOrThrow(Option.fromNullishOr(declarations.get(routeKey)));

/**
 * Every route of the Storefront API with what the edge handles it with. The facts (Channels, owner operations, form)
 * are read from the endpoint annotations of the definition and stated nowhere else; only the route names are listed
 * here, because the compiler needs them to hold the table to exactly the routes of the definition: a route that is
 * missing or extra does not compile. A definition with an endpoint that is not fully stated has no table: the edge
 * does not start with a route it cannot admit.
 */
export const channelRoutes: ChannelRouteTable = Option.getOrThrow(
  Option.liftPredicate(
    {
      'contents.changes': declared('contents.changes'),
      'contents.list': declared('contents.list'),
      'contents.product-read': declared('contents.product-read'),
      'contents.read': declared('contents.read'),
      'contents.variant-read': declared('contents.variant-read'),
      'context.read': declared('context.read'),
      'counterparty-access-change.grant': declared('counterparty-access-change.grant'),
      'counterparty-access-change.revoke': declared('counterparty-access-change.revoke'),
      'counterparty-access.list': declared('counterparty-access.list'),
      'counterparty-address-book.add': declared('counterparty-address-book.add'),
      'counterparty-address-book.clear-default-billing': declared('counterparty-address-book.clear-default-billing'),
      'counterparty-address-book.clear-default-delivery': declared('counterparty-address-book.clear-default-delivery'),
      'counterparty-address-book.remove': declared('counterparty-address-book.remove'),
      'counterparty-address-book.set-default-billing': declared('counterparty-address-book.set-default-billing'),
      'counterparty-address-book.set-default-delivery': declared('counterparty-address-book.set-default-delivery'),
      'counterparty-address-book.update': declared('counterparty-address-book.update'),
      'counterparty-invitation-detail.read': declared('counterparty-invitation-detail.read'),
      'counterparty-invitation.create': declared('counterparty-invitation.create'),
      'counterparty-invitation.deliver': declared('counterparty-invitation.deliver'),
      'counterparty-invitation.revoke': declared('counterparty-invitation.revoke'),
      'counterparty-payment-terms.read': declared('counterparty-payment-terms.read'),
      'counterparty-profile.address-defaults.read': declared('counterparty-profile.address-defaults.read'),
      'counterparty-profile.address.list': declared('counterparty-profile.address.list'),
      'counterparty-profile.address.read': declared('counterparty-profile.address.read'),
      'counterparty-profile.read': declared('counterparty-profile.read'),
      'customer-enrollment-detail.read': declared('customer-enrollment-detail.read'),
      'customer-enrollments.start': declared('customer-enrollments.start'),
      'invitation-acceptance.accept': declared('invitation-acceptance.accept'),
      'markets.list': declared('markets.list'),
      'me.read': declared('me.read'),
      'portal-account-changes.address-book': declared('portal-account-changes.address-book'),
      'portal-account-changes.consent': declared('portal-account-changes.consent'),
      'portal-account-changes.email-verification': declared('portal-account-changes.email-verification'),
      'portal-account-changes.email-verification-request': declared(
        'portal-account-changes.email-verification-request',
      ),
      'portal-account-changes.enrollment-restart': declared('portal-account-changes.enrollment-restart'),
      'portal-account-changes.enrollment-resumption': declared('portal-account-changes.enrollment-resumption'),
      'portal-account-changes.password': declared('portal-account-changes.password'),
      'portal-account-changes.password-reset': declared('portal-account-changes.password-reset'),
      'portal-account-changes.password-reset-request': declared('portal-account-changes.password-reset-request'),
      'portal-account-changes.profile': declared('portal-account-changes.profile'),
      'portal-account-changes.sign-in': declared('portal-account-changes.sign-in'),
      'portal-account-changes.sign-out': declared('portal-account-changes.sign-out'),
      'portal-account.addresses': declared('portal-account.addresses'),
      'portal-account.consent': declared('portal-account.consent'),
      'portal-account.enrollment': declared('portal-account.enrollment'),
      'portal-account.prices': declared('portal-account.prices'),
      'portal-account.profile': declared('portal-account.profile'),
      'portal-account.session': declared('portal-account.session'),
      'products.availability': declared('products.availability'),
      'products.detail': declared('products.detail'),
      'products.list': declared('products.list'),
      'products.price': declared('products.price'),
      'retail-address-book.add': declared('retail-address-book.add'),
      'retail-address-book.clear-default-billing': declared('retail-address-book.clear-default-billing'),
      'retail-address-book.clear-default-delivery': declared('retail-address-book.clear-default-delivery'),
      'retail-address-book.remove': declared('retail-address-book.remove'),
      'retail-address-book.set-default-billing': declared('retail-address-book.set-default-billing'),
      'retail-address-book.set-default-delivery': declared('retail-address-book.set-default-delivery'),
      'retail-address-book.update': declared('retail-address-book.update'),
      'retail-consent-change.change': declared('retail-consent-change.change'),
      'retail-consents.list': declared('retail-consents.list'),
      'retail-payment-term-preference.clear': declared('retail-payment-term-preference.clear'),
      'retail-payment-term-preference.set': declared('retail-payment-term-preference.set'),
      'retail-payment-terms.read': declared('retail-payment-terms.read'),
      'retail-product-price.read': declared('retail-product-price.read'),
      'retail-profile.address-defaults.read': declared('retail-profile.address-defaults.read'),
      'retail-profile.address.list': declared('retail-profile.address.list'),
      'retail-profile.address.read': declared('retail-profile.address.read'),
      'retail-profile.read': declared('retail-profile.read'),
      'search.full': declared('search.full'),
      'search.list': declared('search.list'),
      'search.suggestions': declared('search.suggestions'),
      'storefront-catalog-reads.market-catalog': declared('storefront-catalog-reads.market-catalog'),
      'storefront-catalog-reads.media': declared('storefront-catalog-reads.media'),
      'storefront-inquiries.submit': declared('storefront-inquiries.submit'),
      'storefront-merchandise.customer-orders': declared('storefront-merchandise.customer-orders'),
      'storefront-merchandise.media': declared('storefront-merchandise.media'),
      'storefront-merchandise.records': declared('storefront-merchandise.records'),
      'storefront-orders.place': declared('storefront-orders.place'),
    },
    () => undefinedEndpoints.length === 0,
  ),
);

const pathsOf = new Map(definedEndpoints.map(({ operationId, path }) => [operationId, path]));

/** The path of a route as its definition states it, relative to the mount prefix, with `:name` path selectors. */
export const channelRoutePath = (routeKey: ChannelRouteKey) =>
  Option.getOrThrow(Option.fromNullishOr(pathsOf.get(routeKey)));

export const channelRouteKeys = Struct.keys(channelRoutes);

/**
 * Demo divergence: the demo storefronts' owner relay (`shared/demo-owner-requests.ts`), which is not a route of the
 * Storefront API. The boundary admits it like a public read whose body is its question: the current application, an
 * optional customer account read at the portal realm, and the owner itself.
 */
export const DEMO_OWNER_REQUESTS_ROUTE = 'demo-owner-requests.relay';
/** Demo divergence: the demo storefronts' live-changes stream, relayed from the Shell once admitted. */
export const DEMO_LIVE_CHANGES_ROUTE = 'demo-owner-requests.live-changes';
export type EdgeRouteKey = ChannelRouteKey | typeof DEMO_OWNER_REQUESTS_ROUTE | typeof DEMO_LIVE_CHANGES_ROUTE;

const edgeRoutes = {
  ...channelRoutes,
  [DEMO_LIVE_CHANGES_ROUTE]: {
    channels: ['B2C', 'B2B'],
    form: 'publicRead',
    ownerCalls: ['storefront-registry.api.current-storefront-application', 'shell-super-app live changes'],
  },
  [DEMO_OWNER_REQUESTS_ROUTE]: {
    body: 'question',
    channels: ['B2C', 'B2B'],
    form: 'publicRead',
    ownerCalls: ['storefront-registry.api.current-storefront-application', 'commerce-customer-context', 'demo owner'],
  },
} as const satisfies Readonly<Record<EdgeRouteKey, ChannelRouteDeclaration>>;

/** Every route the edge's boundary admits: the Storefront API's and the demo relay. */
export const edgeRouteKeys = Struct.keys(edgeRoutes);

/** What the boundary admits a route with. */
export const edgeRoute = (routeKey: EdgeRouteKey): ChannelRouteDeclaration => edgeRoutes[routeKey];

/** What a route's body is: `question` when the body is the whole free-text question of a public read. */
export const channelRouteBody = (routeKey: EdgeRouteKey): ChannelRouteDeclaration['body'] => edgeRoute(routeKey).body;

/** The least owner attempt budget a route's configuration may state. */
export const channelRouteOwnerAttempts = (routeKey: EdgeRouteKey): number => {
  const { ownerAttempts, ownerCalls }: ChannelRouteDeclaration = edgeRoutes[routeKey];
  return ownerAttempts ?? ownerCalls.length;
};

const positive = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * The most bytes of a change body the server keeps for the route to read, ahead of any authentication. A route's
 * configured body limit may not exceed it, so the limit alone decides what the route accepts. `server/modern.server.ts`
 * states the same number.
 */
export const CHANGE_BODY_CEILING_BYTES = 65_536;

/**
 * The deadline, body size and owner attempt budget of one route. They come from required deployment
 * configuration set from measurement: there is no default and no unlimited value.
 */
const ChannelRouteLimitSchema = Schema.Struct({
  deadlineMillis: positive,
  maxBodyBytes: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(CHANGE_BODY_CEILING_BYTES),
  ),
  maxOwnerAttempts: positive,
});

const attemptBudgetCovers = (routeKey: EdgeRouteKey, { maxOwnerAttempts }: { readonly maxOwnerAttempts: number }) =>
  maxOwnerAttempts >= channelRouteOwnerAttempts(routeKey);
const attemptBudgetMessage = 'An owner attempt budget must cover the owner calls of its route';

export const ChannelRouteLimitsSchema = Schema.Record(Schema.Literals(channelRouteKeys), ChannelRouteLimitSchema).check(
  Schema.makeFilter((limits) =>
    channelRouteKeys.every((routeKey) => attemptBudgetCovers(routeKey, limits[routeKey]))
      ? undefined
      : attemptBudgetMessage,
  ),
);

/**
 * One entry of the deployment document as written: an object of scalars, not yet the limit of its route. A member that
 * is not a scalar fails the whole document; a missing or unusable entry fails only its own route (`decodeRouteLimit`).
 */
const RouteLimitEntrySchema = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
);

const routeLimitsDocument = Config.schema(
  Schema.fromJsonString(Schema.Record(Schema.String, RouteLimitEntrySchema)),
  'ONTOS_STOREFRONT_ROUTE_LIMITS',
);

const decodeRouteLimit = (routeKey: EdgeRouteKey) =>
  Schema.decodeUnknownEffect(
    ChannelRouteLimitSchema.check(
      Schema.makeFilter((limit) => (attemptBudgetCovers(routeKey, limit) ? undefined : attemptBudgetMessage)),
    ),
  );

/**
 * The limits of one route, read from the deployment document per request. Only the entry of this route has to be
 * present and usable, so a missing or invalid entry never takes down another route.
 */
export const channelRouteLimits = (routeKey: EdgeRouteKey) =>
  routeLimitsDocument.pipe(
    Effect.flatMap((document) =>
      decodeRouteLimit(routeKey)(document[routeKey]).pipe(Effect.mapError((cause) => new Config.ConfigError(cause))),
    ),
  );
