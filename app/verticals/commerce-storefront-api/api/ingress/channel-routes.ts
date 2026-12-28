import {
  isLocalizedResourceKey,
  channelEndpoints,
  routingOwnerAttempts,
  decodeRouteLimit,
} from '@app/commerce-storefront-api-contracts/deployment';
import type { StorefrontEndpoint } from '@app/commerce-storefront-api-contracts/annotations';
import type { ChannelRouteKey } from '@app/commerce-storefront-api-contracts/deployment';
import type { StorefrontChannel } from '@app/commerce-storefront-api-contracts';
import { Config, Context, Effect, Record, Schema } from 'effect';

export {
  CHANGE_BODY_CEILING_BYTES,
  CONTENT_VISIBILITY_BATCH_BUDGET,
  LISTING_STOCK_OWNER_ATTEMPTS,
  PRODUCT_SCAN_PAGE_BUDGET,
  PRODUCT_SCAN_PAGE_SIZE,
  PRODUCT_SUMMARY_STEP,
  STOREFRONT_MARKETS_BUDGET,
  ChannelRouteLimitsSchema,
  channelRouteKeys,
  channelRouteOwnerAttempts,
  listingQuestionOwnerAttempts,
} from '@app/commerce-storefront-api-contracts/deployment';
export type {
  ChangeRouteKey,
  ChannelRouteKey,
  QuestionRouteKey,
  ReadRouteKey,
} from '@app/commerce-storefront-api-contracts/deployment';

/**
 * What every route of the edge is handled with: the adapter form, the mandatory Channels and the owner capabilities one
 * request may call. The HttpApi definition states all three once (ADR-0037, decision 1); the table below is read from it.
 */
const ChannelRouteFormSchema = Schema.Literals([
  'customerAction',
  'customerRead',
  'guestOrCustomerAction',
  'guestOrCustomerRead',
  'publicAction',
  'publicRead',
]);
export type ChannelRouteForm = typeof ChannelRouteFormSchema.Type;

export class AdmittedRouteDeadline extends Context.Service<
  AdmittedRouteDeadline,
  { readonly deadlineMillis: number; readonly maxOwnerAttempts: number; readonly routeKey: ChannelRouteKey }
>()('@app/commerce-storefront-api/api/ingress/channel-routes/AdmittedRouteDeadline') {}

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
  readonly ownerCalls: readonly string[];
}

/** The most Products of one Catalog summary call, which assesses them together. */
export const PRODUCT_SUMMARY_BATCH_SIZE = 25;
/** The most Products one Assortment listing decides, which is how a Content answer's named Products are asked. */
export const CONTENT_VISIBILITY_BATCH_SIZE = 50;

/**
 * The questions of Search, which a signed-in asker may put too: they stay public reads of the storefront's own
 * credential, and a signed-in asker's own discovery proof is asked for by the discovery path of the boundary.
 */
const DISCOVERY_QUESTIONS: ReadonlySet<string> = new Set([
  'search.full',
  'search.list',
  'search.preview',
  'search.suggestions',
]);

/**
 * The form of a route follows from who calls it and its method: a route for guests alone reads or, with any other method
 * than `GET`, changes with the storefront's own credential; a customer reads or changes with a proven session. A
 * declaration that names a guest beside a customer actor has the Guest-or-customer form (ADR-0037, amendment of
 * 19 December 2026): a presented customer session is proven and refused when unusable, never served as a Guest, and a
 * request without one is the visitor's own, served under its Guest session.
 */
export const formOf = ({ annotations, method, operationId }: StorefrontEndpoint): ChannelRouteForm => {
  const { actors } = annotations.audience;
  if (actors.every((actor) => actor === 'guest' || actor === 'portal') || DISCOVERY_QUESTIONS.has(operationId)) {
    return annotations.errorCodes.includes('ACTION_IDEMPOTENCY_KEY_REQUIRED') ? 'publicAction' : 'publicRead';
  }
  if (actors.includes('guest')) {
    return method === 'GET' ? 'guestOrCustomerRead' : 'guestOrCustomerAction';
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
export const isChangeForm = (form: ChannelRouteForm): boolean =>
  form === 'customerAction' || form === 'guestOrCustomerAction' || form === 'publicAction';

/** Whether a route of this form may be called with no customer session, as the visitor's own request. */
export const isGuestOrCustomerForm = (form: ChannelRouteForm): boolean =>
  form === 'guestOrCustomerAction' || form === 'guestOrCustomerRead';

const declarationOf = (endpoint: StorefrontEndpoint): ChannelRouteDeclaration => {
  const { audience, ownerOperations } = endpoint.annotations;
  const form = formOf(endpoint);
  return { ...bodyOf(endpoint, form), channels: audience.channels, form, ownerCalls: ownerOperations };
};

export const channelRoutes = Record.map<ChannelRouteKey, StorefrontEndpoint, ChannelRouteDeclaration>(declarationOf)(
  channelEndpoints,
);

/** The path relative to the mount prefix, with `:name` path selectors. */
export const channelRoutePath = (routeKey: ChannelRouteKey) => channelEndpoints[routeKey].path;

/** What a route's body is: `question` when the body is the whole free-text question of a public read. */
export const channelRouteBody = (routeKey: ChannelRouteKey): ChannelRouteDeclaration['body'] =>
  channelRoutes[routeKey].body;

export const requestOwnerAttempts = (route: ChannelRouteKey, configured: number) => {
  if (route === 'context.read') {
    return Math.min(configured, 2);
  }
  return isLocalizedResourceKey(route) ? Math.min(configured, routingOwnerAttempts(true)) : configured;
};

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

/**
 * The limits of one route, read from the deployment document per request. Only the entry of this route has to be
 * present and usable, so a missing or invalid entry never takes down another route.
 */
export const channelRouteLimits = (routeKey: ChannelRouteKey) =>
  routeLimitsDocument.pipe(
    Effect.flatMap((document) =>
      decodeRouteLimit(routeKey)(document[routeKey]).pipe(Effect.mapError((cause) => new Config.ConfigError(cause))),
    ),
  );

/**
 * The anonymous routes of a Channel that is served only where the application's registration states it public
 * (ADR-0038 and ADR-0041). An application that does not is refused as for any route outside its Channels.
 */
export const PUBLISHED_CHANNEL_ROUTES: ReadonlySet<ChannelRouteKey> = new Set([
  'products.b2b-availability',
  'products.b2b-detail',
  'products.b2b-price',
]);
