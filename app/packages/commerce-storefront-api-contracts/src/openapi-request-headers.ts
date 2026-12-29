import { Context, Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSecurity, OpenApi } from 'effect/http-api';

import type { StorefrontEndpointAnnotations } from './annotations.ts';
import {
  StorefrontActionRequestHeadersSchema,
  StorefrontCustomerSessionSchema,
  StorefrontGuestPurchaseRequestHeadersSchema,
  StorefrontGuestSessionRefSchema,
  StorefrontReadRequestHeadersSchema,
  StorefrontVersionedChangeRequestHeadersSchema,
  storefrontAcceptsGuestSession,
  storefrontChangeMethods,
  storefrontHeaderNames,
} from './request-headers.ts';

/*
 * The request headers and the Bearer security the edge enforces, stated in the OpenAPI document (ADR-0037, decision 3;
 * audit T2-4 and T2-5). The edge admits a request itself, before anything of it is decoded (`StorefrontChannelBoundary`),
 * and refuses a header the way its own answers state, so the mounted API declares no header and no security: a
 * framework that decoded them would answer a request the edge accepts today as another problem. The document states
 * them instead, generated from the schemas the edge's admission is held to (`request-headers.ts`) and attached to the
 * documented copy of the API only, never to the mounted one.
 */

/**
 * The form of an endpoint's request: what it reads of the headers. Only a question serving both the Guest and a
 * customer (a Retail shopper or a business buyer) admits a signed-in selection. A public change that can answer `CUSTOMER_SESSION_INVALID` relays a presented session.
 */
const RequestFormSchema = Schema.Literals([
  'customerAction',
  'customerRead',
  'guestOrCustomerAction',
  'guestOrCustomerRead',
  'guestOrCustomerVersionedChange',
  'guestPurchaseRead',
  'portalRead',
  'publicAction',
  'publicRead',
  'publicSessionAction',
  'signedInQuestion',
  'versionedChange',
]);
type RequestForm = typeof RequestFormSchema.Type;

const isChange = (method: string) => storefrontChangeMethods.some((changeMethod) => changeMethod === method);

/**
 * A public read sends the read headers whatever its method: a question (ADR-0037, decision 8, proposed) is a `POST`
 * that takes no key. A change of a versioned resource answers `428` without `If-Match`, so its stated errors say so.
 */
const requestFormOf = (
  method: string,
  { audience, errorCodes, ownerOperations }: StorefrontEndpointAnnotations,
): RequestForm => {
  // Demo divergence: a demo storefront's portal route hands a presented session to the Commerce Portal realm.
  if (audience.actors.includes('portal')) {
    return isChange(method) && errorCodes.includes('ACTION_IDEMPOTENCY_KEY_REQUIRED')
      ? 'publicSessionAction'
      : 'portalRead';
  }
  if (
    method === 'POST' &&
    !errorCodes.includes('ACTION_IDEMPOTENCY_KEY_REQUIRED') &&
    audience.actors.includes('guest') &&
    audience.actors.some((actor) => actor !== 'guest')
  ) {
    return 'signedInQuestion';
  }
  const guest = audience.actors.every((actor) => actor === 'guest');
  if (!guest && audience.actors.includes('guest')) {
    if (!isChange(method)) {
      return 'guestOrCustomerRead';
    }
    return errorCodes.includes('ACTION_REVISION_REQUIRED') ? 'guestOrCustomerVersionedChange' : 'guestOrCustomerAction';
  }
  if (!isChange(method)) {
    if (!guest) {
      return 'customerRead';
    }
    return storefrontAcceptsGuestSession(ownerOperations, audience.channels) ? 'guestPurchaseRead' : 'publicRead';
  }
  if (guest) {
    if (!errorCodes.includes('ACTION_IDEMPOTENCY_KEY_REQUIRED')) {
      return 'publicRead';
    }
    return errorCodes.includes('CUSTOMER_SESSION_INVALID') ? 'publicSessionAction' : 'publicAction';
  }
  return errorCodes.includes('ACTION_REVISION_REQUIRED') ? 'versionedChange' : 'customerAction';
};

const customerSessionField = { [storefrontHeaderNames.customerSession]: StorefrontCustomerSessionSchema };

/** A Guest-or-customer route reads both sessions, each optional: without a customer session the caller is a Guest. */
const optionalSessionFields = {
  [storefrontHeaderNames.customerSession]: Schema.optionalKey(StorefrontCustomerSessionSchema),
  [storefrontHeaderNames.guestSession]: Schema.optionalKey(StorefrontGuestSessionRefSchema),
};

const headerSchemas = {
  customerAction: Schema.Struct({ ...StorefrontActionRequestHeadersSchema.fields, ...customerSessionField }),
  customerRead: Schema.Struct({ ...StorefrontReadRequestHeadersSchema.fields, ...customerSessionField }),
  guestOrCustomerAction: Schema.Struct({ ...StorefrontActionRequestHeadersSchema.fields, ...optionalSessionFields }),
  guestOrCustomerRead: Schema.Struct({ ...StorefrontReadRequestHeadersSchema.fields, ...optionalSessionFields }),
  guestOrCustomerVersionedChange: Schema.Struct({
    ...StorefrontVersionedChangeRequestHeadersSchema.fields,
    ...optionalSessionFields,
  }),
  guestPurchaseRead: StorefrontGuestPurchaseRequestHeadersSchema,
  publicAction: StorefrontActionRequestHeadersSchema,
  publicRead: StorefrontReadRequestHeadersSchema,
  // A visitor's change reads no session; the one that relays an existing account hands a presented one to its owner.
  publicSessionAction: Schema.Struct({
    ...StorefrontActionRequestHeadersSchema.fields,
    [storefrontHeaderNames.customerSession]: Schema.optionalKey(StorefrontCustomerSessionSchema),
  }),
  // Demo divergence: a demo storefront's portal read hands a presented session to the Commerce Portal realm.
  portalRead: Schema.Struct({
    ...StorefrontReadRequestHeadersSchema.fields,
    [storefrontHeaderNames.customerSession]: Schema.optionalKey(StorefrontCustomerSessionSchema),
  }),
  signedInQuestion: Schema.Struct({
    ...StorefrontReadRequestHeadersSchema.fields,
    [storefrontHeaderNames.customerSession]: Schema.optionalKey(StorefrontCustomerSessionSchema),
  }),
  versionedChange: Schema.Struct({
    ...StorefrontVersionedChangeRequestHeadersSchema.fields,
    ...customerSessionField,
  }),
} satisfies Record<RequestForm, Schema.Top>;

/** What each header means to a client; the schemas hold the shape, this holds the words. */
const headerDescriptions = new Map(
  Object.entries({
    [storefrontHeaderNames.channel]:
      'The Channel the storefront calls for, `B2C` or `B2B`, exactly so. Required; an absent or unknown value is a `400`, and a Channel the route does not serve is a `403`.',
    [storefrontHeaderNames.correlationId]:
      'A token of up to 128 letters, digits and `.:_-` that identifies the request in logs and authorizes nothing. It is stated back in the `X-Correlation-Id` of the answer; an absent or malformed one is replaced by one the edge makes.',
    [storefrontHeaderNames.customerSession]:
      'The signed-in customer’s session as the storefront holds it. Required on every customer route, which is every route but the public reads and changes: an absent session is a `401`, and so is one the owner does not accept. On the enrollment start it is needed only for an existing account, and its portal cookies are handed to the realm unverified. A secret, never logged. A Guest-or-customer route (the Cart) takes it optionally: without it the caller is a Guest, and a presented session that is not usable is refused, never served as a Guest.',
    [storefrontHeaderNames.guestSession]:
      'The Guest session of this anonymous visitor, a `guestSessionRef` issued by Customer Context. Optional: without it the purchase is answered as an anonymous display. With it, Customer Context verifies the session for the price and the availability; an unknown, expired or revoked one is a `400`. A Guest-or-customer route (the Cart) also reads it and states, in its answer, the Guest continuity it issued or verified; the first change needs no earlier call.',
    [storefrontHeaderNames.idempotencyKey]:
      'Names one intended change, 1 to 200 characters without control characters. Required on every change (absent is a `428`, malformed a `400`); a repeat of the change states the same key.',
    [storefrontHeaderNames.ifMatch]:
      'The revision the change applies to: exactly one strong entity tag, as an `ETag` of the resource read states it, for example `"3"`. Required on a change of a versioned resource: absent is a `428`, a weak tag, a list or `*` is a `400`, and a revision another change replaced is a `412`.',
    [storefrontHeaderNames.traceparent]:
      'The W3C Trace Context `traceparent`, version 00. The request continues a valid one; an absent or malformed one starts a trace of its own.',
  }),
);

const ParametersSchema = Schema.Array(
  Schema.Struct({ in: Schema.String, name: Schema.String, required: Schema.Boolean }),
);
type Parameter = (typeof ParametersSchema.Type)[number];
const isParameters = Schema.is(ParametersSchema);

/** The header parameters the framework generates for a header schema, so the document states what a mounted header would. */
const generatedHeaderParameters = (headers: Schema.Top): readonly Parameter[] => {
  const probe = HttpApiEndpoint.get('probe', '/probe', { headers });
  const document = OpenApi.fromApi(HttpApi.make('Probe').add(HttpApiGroup.make('probe').add(probe)));
  return document.paths['/probe']?.get?.parameters ?? [];
};

const signedInQuestionHeaders = new Map<string, string>([
  [
    storefrontHeaderNames.customerSession,
    'Required with `retail` or `b2b`, and so on every question of the B2B Channel: a missing or unverified session is a 401. Ignored on a B2C question without either. Never logged.',
  ],
  [storefrontHeaderNames.correlationId, 'Ignored. The edge generates a new correlation id for each question.'],
  [storefrontHeaderNames.traceparent, 'Ignored. The edge starts a new trace for each question.'],
]);

const requestHeaderParameters = (form: RequestForm): readonly Parameter[] =>
  generatedHeaderParameters(headerSchemas[form]).map((parameter) => ({
    ...parameter,
    description:
      (form === 'signedInQuestion' ? signedInQuestionHeaders.get(parameter.name) : undefined) ??
      headerDescriptions.get(parameter.name),
    // `If-Match` stays optional in the schema because its absence is an answer of its own (`428`); the client must send it.
    required:
      parameter.required ||
      ((form === 'versionedChange' || form === 'guestOrCustomerVersionedChange') &&
        parameter.name === storefrontHeaderNames.ifMatch),
  }));

const parametersByForm = {
  customerAction: requestHeaderParameters('customerAction'),
  customerRead: requestHeaderParameters('customerRead'),
  guestOrCustomerAction: requestHeaderParameters('guestOrCustomerAction'),
  guestOrCustomerRead: requestHeaderParameters('guestOrCustomerRead'),
  guestOrCustomerVersionedChange: requestHeaderParameters('guestOrCustomerVersionedChange'),
  guestPurchaseRead: requestHeaderParameters('guestPurchaseRead'),
  portalRead: requestHeaderParameters('portalRead'),
  publicAction: requestHeaderParameters('publicAction'),
  publicRead: requestHeaderParameters('publicRead'),
  publicSessionAction: requestHeaderParameters('publicSessionAction'),
  signedInQuestion: requestHeaderParameters('signedInQuestion'),
  versionedChange: requestHeaderParameters('versionedChange'),
} satisfies Record<RequestForm, readonly Parameter[]>;

/** The part of a generated operation this module reads; the rest passes through. */
interface StatedOperation {
  readonly parameters?: unknown;
}

/** The OpenAPI annotation that adds an endpoint's request headers after its path parameters. */
export const storefrontRequestHeaderAnnotations = (method: string, annotations: StorefrontEndpointAnnotations) => {
  const headers = parametersByForm[requestFormOf(method, annotations)];
  return Context.make(OpenApi.Transform, (operation: StatedOperation) => {
    const stated = isParameters(operation.parameters) ? operation.parameters : [];
    return {
      ...operation,
      parameters: [
        ...stated.filter(({ in: place }) => place === 'path'),
        ...headers,
        ...stated.filter(({ in: place }) => place !== 'path'),
      ],
    };
  });
};

/**
 * The Bearer security of every operation of the document: the storefront's access token, which the edge verifies before
 * it reads anything else of a request. It is attached to the documented copy of the API only; the mounted API's
 * `StorefrontChannelBoundary` does the verifying.
 */
export class StorefrontBearerSecurity extends HttpApiMiddleware.Service<StorefrontBearerSecurity>()(
  '@app/commerce-storefront-api-contracts/openapi-request-headers/StorefrontBearerSecurity',
  {
    security: {
      bearer: HttpApiSecurity.bearer.pipe(
        HttpApiSecurity.annotate(
          OpenApi.Description,
          'The access token of the storefront, sent as `Authorization: Bearer <token>` on every operation of this document; a request without a valid one is a `401` with `WWW-Authenticate: Bearer`. The documentation routes `GET /storefront/v1/openapi.json` and `GET /storefront/v1/docs` are served without a token and are not operations of this document.',
        ),
      ),
    },
  },
) {}
