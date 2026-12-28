import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { isDemoStorefrontRoute } from '@app/commerce-storefront-api-contracts/demo-storefront-groups';
import type { StorefrontEndpoint } from '@app/commerce-storefront-api-contracts/annotations';
import { StorefrontCounterpartyAccessChangeGrantResponseSchema } from '@app/commerce-storefront-api-contracts/counterparty-access-change';
import { storefrontProblemCatalogue } from '@app/commerce-storefront-api-contracts/error-catalogue';
import type { StorefrontProblemCode } from '@app/commerce-storefront-api-contracts/error-catalogue';
import {
  storefrontDocumentationPaths,
  storefrontOpenApiDocument,
} from '@app/commerce-storefront-api-contracts/openapi';
import { StorefrontRetailAddressBookAddResponseSchema } from '@app/commerce-storefront-api-contracts/retail-address-book';
import { storefrontChangeMethods, storefrontHeaderNames } from '@app/commerce-storefront-api-contracts/request-headers';
import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { channelRoutes } from '../../api/ingress/channel-routes.ts';

/*
 * The REST conventions of ADR-0037 decision 2 and 4, stated on the real HttpApi definition and its generated OpenAPI
 * document (audit T3-27). The wire behaviour of the Storefront API is frozen, so this is not "make it conventional":
 * each convention is asserted as it holds today, and every present deviation is an explicit allow-list entry naming its
 * audit finding. A new deviation that is not listed fails; a listed deviation that no longer exists fails too, so
 * a later REST change must edit this file on purpose and the list stays true.
 *
 * Declared error statuses are not asserted: the document gives every operation the same thirteen, so the facts of a
 * change are read from its stated error codes (`x-ontos-error-codes`) and the catalogue's statuses for them.
 */

const { endpoints: definedEndpoints, gaps } = readStorefrontEndpoints(StorefrontApi);
// Demo divergence: the demo groups are held by their own tests.
const endpoints = definedEndpoints.filter(({ operationId }) => !isDemoStorefrontRoute(operationId));
const document = storefrontOpenApiDocument(StorefrontApi, '/commerce-storefront-api-api');

const OperationSchema = Schema.Struct({
  operationId: Schema.optionalKey(Schema.String.pipe(Schema.brand('StorefrontOperationId'))),
  parameters: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        in: Schema.String,
        name: Schema.String,
        required: Schema.optionalKey(Schema.Boolean),
        schema: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  ),
  responses: Schema.Record(
    Schema.String,
    Schema.Struct({
      content: Schema.optionalKey(Schema.Unknown),
      headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
  security: Schema.optionalKey(Schema.Array(Schema.Record(Schema.String, Schema.Array(Schema.String)))),
});
const decodePathItem = Schema.decodeUnknownSync(Schema.Record(Schema.String, OperationSchema));

interface Route {
  readonly codes: ReadonlySet<StorefrontProblemCode>;
  readonly endpoint: StorefrontEndpoint;
  /** The declared header parameters by their lower-case name, each with whether it is required. */
  readonly headers: ReadonlyMap<string, boolean>;
  readonly id: string;
  /** A change method on a route that is not a question (ADR-0037, decision 8, proposed). */
  readonly isChange: boolean;
  readonly isQuestion: boolean;
  readonly requiredQuery: readonly string[];
  /** The security requirements the operation declares: the names of the schemes of each alternative. */
  readonly security: readonly (readonly string[])[];
  /** The declared 2xx answers: status to the sorted response header names, and whether it declares a body. */
  readonly successes: ReadonlyMap<number, { readonly body: boolean; readonly headers: readonly string[] }>;
}

const questionIds = new Set(
  Object.entries(channelRoutes).flatMap(([id, declaration]) => (declaration.body === 'question' ? [id] : [])),
);
const isQuestion = (id: string) => questionIds.has(id);

const routeOf = (endpoint: StorefrontEndpoint): Route => {
  const path = endpoint.path.replaceAll(/:(?<name>\w+)/gu, '{$<name>}');
  const operation = decodePathItem(document.paths[path])[endpoint.method.toLowerCase()];
  if (operation === undefined) {
    throw new Error(`The document states no ${endpoint.method} ${path}`);
  }
  const successes = new Map<number, { readonly body: boolean; readonly headers: readonly string[] }>();
  for (const [status, response] of Object.entries(operation.responses)) {
    if (/^2\d\d$/u.test(status)) {
      successes.set(Number(status), {
        body: response.content !== undefined,
        headers: Object.keys(response.headers ?? {}).toSorted(),
      });
    }
  }
  return {
    codes: new Set(endpoint.annotations.errorCodes),
    endpoint,
    headers: new Map(
      (operation.parameters ?? [])
        .filter(({ in: place }) => place === 'header')
        .map(({ name, required }) => [name, required === true]),
    ),
    id: endpoint.operationId,
    isChange: storefrontChangeMethods.some((method) => method === endpoint.method) && !isQuestion(endpoint.operationId),
    isQuestion: isQuestion(endpoint.operationId),
    requiredQuery: (operation.parameters ?? [])
      .filter(({ in: place, required }) => place === 'query' && required === true)
      .map(({ name }) => name)
      .toSorted(),
    security: (operation.security ?? []).map((requirement) => Object.keys(requirement)),
    successes,
  };
};

/**
 * Demo divergence (demo/sales-crm only): the demo storefronts' Commerce Portal realm routes (`portal-realm.ts` of the
 * contracts) relay fixed realm operations and are held to their own conventions at the end of this file.
 */
const isPortalRoute = (id: string) => id.startsWith('portal-account');
const routes = endpoints.map(routeOf).filter(({ id }) => !isPortalRoute(id));
const portalRoutes = endpoints.map(routeOf).filter(({ id }) => isPortalRoute(id));
const changes = routes.filter(({ isChange }) => isChange);
const questions = routes.filter(({ isQuestion: question }) => question);
const reads = routes.filter(({ isChange, isQuestion: question }) => !isChange && !question);
const routeById = (id: string): Route => {
  const route = routes.find((candidate) => candidate.id === id);
  if (route === undefined) {
    throw new Error(`The Storefront API defines no ${id}`);
  }
  return route;
};
const idsOf = (selected: readonly Route[]) => selected.map(({ id }) => id).toSorted();
const statusesOf = (route: Route) => [...route.successes.keys()].toSorted((left, right) => left - right);
const declaresHeader = (route: Route, header: string) =>
  [...route.successes.values()].some(({ headers }) => headers.includes(header));

const hasCode = (route: Route, code: StorefrontProblemCode) => route.codes.has(code);
const statusesOfCode = (code: StorefrontProblemCode): readonly number[] => storefrontProblemCatalogue[code].statuses;

/** The routes of an allow-list entry, by operation id, must all exist: a stale entry fails the test of its list. */
const known = new Set(routes.map(({ id }) => id));
const idsExist = (ids: readonly string[]) => ids.filter((id) => !known.has(id));

describe('the Storefront API definition the conventions are read from', () => {
  it('states every endpoint fully, with 74 operations whose answers all decode', () => {
    expect(gaps).toStrictEqual([]);
    expect(routes).toHaveLength(74);
    const countOf = (method: string) => routes.filter(({ endpoint }) => endpoint.method === method).length;
    expect(['DELETE', 'GET', 'PATCH', 'POST', 'PUT'].map(countOf)).toStrictEqual([10, 36, 3, 17, 8]);
    for (const path of [
      '/storefront/v1/pages',
      '/storefront/v1/product-details',
      '/storefront/v1/articles',
      '/storefront/v1/homepage',
      '/storefront/v1/addresses',
      '/storefront/v1/host-bindings',
      '/storefront/v1/guest-sessions',
    ]) {
      expect(document.paths).not.toHaveProperty(path);
    }
    expect(routes.every(({ successes }) => successes.size > 0)).toBe(true);
  });
});

const segmentsOf = ({ endpoint }: Route) =>
  endpoint.path.split('/').filter((segment) => segment !== '' && !segment.startsWith(':'));

describe('no verb in a path (ADR-0037 decision 2)', () => {
  // Words a path segment must not be made of; `acceptance`, `deliveries` and `content-changes` are nouns.
  const verbs = new Set([
    'accept',
    'activate',
    'add',
    'approve',
    'assign',
    'cancel',
    'change',
    'clear',
    'create',
    'delete',
    'deliver',
    'get',
    'grant',
    'invite',
    'list',
    'read',
    'remove',
    'resend',
    'resolve',
    'revoke',
    'send',
    'set',
    'update',
  ]);
  it('has no path segment that is, or is made of, an action verb', () => {
    const verbal = routes.flatMap((route) =>
      segmentsOf(route)
        .flatMap((segment) => segment.split('-'))
        .filter((word) => verbs.has(word))
        .map((word) => `${route.id}: ${word}`),
    );
    expect(verbal).toStrictEqual([]);
  });

  it('keeps every path under /storefront/v1/', () => {
    expect(routes.every(({ endpoint }) => endpoint.path.startsWith('/storefront/v1/'))).toBe(true);
    expect(routes.every(({ endpoint }) => endpoint.version === 1)).toBe(true);
  });
});

describe('a question is a POST read that answers 200 (ADR-0037, decision 8, proposed)', () => {
  it('asks the four Search questions as POST bodies with no query, answering 200 without Location or a key', () => {
    expect(idsOf(questions)).toStrictEqual(['search.full', 'search.list', 'search.preview', 'search.suggestions']);
    for (const route of questions) {
      expect(route.endpoint.method, route.id).toBe('POST');
      expect(route.endpoint.schemas.payload.length, route.id).toBeGreaterThan(0);
      expect(route.endpoint.schemas.query, route.id).toBeUndefined();
      expect(route.endpoint.annotations.audience.actors, route.id).toStrictEqual(['guest', 'retail', 'b2b']);
      expect(statusesOf(route), route.id).toStrictEqual([200]);
      expect(declaresHeader(route, 'location'), route.id).toBe(false);
      expect(route.headers.has(storefrontHeaderNames.idempotencyKey), route.id).toBe(false);
      expect(
        [...route.codes].filter((code) => code.startsWith('ACTION_')),
        route.id,
      ).toStrictEqual([]);
    }
  });
});

describe('POST creates with 201 and Location', () => {
  const posts = routes.filter(({ endpoint, isQuestion: question }) => endpoint.method === 'POST' && !question);

  // T4-7 / lane-4 L4-17: the invitation create also answers 200 ALREADY_PENDING, with the existing one's Location;
  // an enrollment start answers 200 EXISTING where an equivalent start already created the enrollment (ADR-0039).
  const alsoAnswers200 = ['counterparty-invitation.create', 'customer-enrollments.start'];
  // The Cart: a change answers its acknowledgement (never a created resource with a Location of its own: the Cart is read
  // at `/carts/current`), so these POSTs answer 200 alone, with the revision as ETag. Checkout's price consent answers the
  // review to return to and its submission the outcome (or the fresh review), read again at `/checkouts/current`.
  const answers200Only = [
    'cart-changes.add',
    'cart-changes.confirm-price',
    'cart-changes.repeat-order',
    'cart-changes.set-choice',
    'cart-changes.transfer',
    'checkout-changes.consent-price',
    'checkout-changes.submit',
  ];

  it('declares 201 with Location on every POST, and no other status than the listed 200', () => {
    expect(idsOf(posts)).toStrictEqual([
      'cart-changes.add',
      'cart-changes.confirm-price',
      'cart-changes.repeat-order',
      'cart-changes.set-choice',
      'cart-changes.transfer',
      'checkout-changes.consent-price',
      'checkout-changes.submit',
      'counterparty-access-change.grant',
      'counterparty-address-book.add',
      'counterparty-invitation.create',
      'counterparty-invitation.deliver',
      'customer-enrollments.start',
      'retail-address-book.add',
    ]);
    for (const route of posts) {
      if (answers200Only.includes(route.id)) {
        expect(statusesOf(route), route.id).toStrictEqual([200]);
        expect(declaresHeader(route, 'location'), route.id).toBe(false);
        continue;
      }
      expect(statusesOf(route), route.id).toStrictEqual(alsoAnswers200.includes(route.id) ? [200, 201] : [201]);
      for (const [status, { headers }] of route.successes) {
        expect(headers, `${route.id} ${status}`).toContain('location');
      }
    }
  });

  it('keeps the 200 of the invitation create: a listed deviation that disappears fails (T4-7)', () => {
    expect(idsExist(alsoAnswers200)).toStrictEqual([]);
    expect(posts.filter(({ successes }) => successes.has(200)).map(({ id }) => id)).toStrictEqual([
      ...answers200Only,
      ...alsoAnswers200,
    ]);
  });
});

describe('DELETE answers 204 without a body', () => {
  const deletes = routes.filter(({ endpoint }) => endpoint.method === 'DELETE');

  it('declares only 204 and no content on every DELETE', () => {
    expect(deletes).toHaveLength(10);
    for (const route of deletes) {
      expect(statusesOf(route), route.id).toStrictEqual([204]);
      expect(route.successes.get(204)?.body, route.id).toBe(false);
    }
  });
});

describe('PUT and PATCH answer 200', () => {
  it('declares only 200 and no Location on every PUT and PATCH (T3-21: the acceptance is a PUT that answers no Location)', () => {
    for (const route of routes.filter(({ endpoint }) => ['PATCH', 'PUT'].includes(endpoint.method))) {
      expect(statusesOf(route), route.id).toStrictEqual([200]);
      expect(declaresHeader(route, 'location'), route.id).toBe(false);
    }
  });
});

describe('every change requires an Idempotency-Key, which is a 428', () => {
  it('declares ACTION_IDEMPOTENCY_KEY_REQUIRED, a 428, on every change route', () => {
    expect(statusesOfCode('ACTION_IDEMPOTENCY_KEY_REQUIRED')).toStrictEqual([428]);
    expect(changes).toHaveLength(34);
    expect(idsOf(changes.filter((route) => !hasCode(route, 'ACTION_IDEMPOTENCY_KEY_REQUIRED')))).toStrictEqual([]);
  });

  it('declares a repeat with another body (ACTION_IDEMPOTENCY_CONFLICT) on every change route', () => {
    expect(idsOf(changes.filter((route) => !hasCode(route, 'ACTION_IDEMPOTENCY_CONFLICT')))).toStrictEqual([]);
  });
});

describe('a read declares no ACTION_ code', () => {
  it('states no ACTION_ error code on any GET, and never a Replayed or revision refusal', () => {
    expect(reads).toHaveLength(36);
    expect(reads.flatMap((route) => [...route.codes].filter((code) => code.startsWith('ACTION_')))).toStrictEqual([]);
    expect(reads.filter((route) => declaresHeader(route, 'idempotent-replayed')).map(({ id }) => id)).toStrictEqual([]);
  });
});

describe('a versioned change declares 428 and 412', () => {
  // The 24 changes that name the revision they change in If-Match; each answers 428 without it and 412 when it is stale.
  const versioned = [
    'cart-changes.change',
    'cart-changes.confirm-price',
    'cart-changes.remove',
    'cart-changes.set-choice',
    'checkout-changes.consent-price',
    'checkout-changes.review',
    'checkout-changes.submit',
    'counterparty-address-book.clear-default-billing',
    'counterparty-address-book.clear-default-delivery',
    'counterparty-address-book.remove',
    'counterparty-address-book.set-default-billing',
    'counterparty-address-book.set-default-delivery',
    'counterparty-address-book.update',
    'counterparty-invitation.deliver',
    'counterparty-invitation.revoke',
    'retail-address-book.clear-default-billing',
    'retail-address-book.clear-default-delivery',
    'retail-address-book.remove',
    'retail-address-book.set-default-billing',
    'retail-address-book.set-default-delivery',
    'retail-address-book.update',
    'retail-consent-change.change',
    'retail-payment-term-preference.clear',
    'retail-payment-term-preference.set',
  ];
  // Lane-4 matrix rows 2 and 20: a PUT/PATCH/DELETE with no revision to compare. The grant has no revision and the
  // acceptance is an event; neither is conditional.
  const unversionedWithoutRevision = ['counterparty-access-change.revoke', 'invitation-acceptance.accept'];

  it('declares ACTION_REVISION_REQUIRED (428) on exactly the versioned changes', () => {
    expect(statusesOfCode('ACTION_REVISION_REQUIRED')).toStrictEqual([428]);
    expect(idsExist([...versioned, ...unversionedWithoutRevision])).toStrictEqual([]);
    expect(idsOf(changes.filter((route) => hasCode(route, 'ACTION_REVISION_REQUIRED')))).toStrictEqual(versioned);
  });

  it('declares ACTION_REVISION_CONFLICT, which answers 412, on every versioned change', () => {
    expect(statusesOfCode('ACTION_REVISION_CONFLICT')).toContain(412);
    expect(
      idsOf(changes.filter((route) => versioned.includes(route.id) && !hasCode(route, 'ACTION_REVISION_CONFLICT'))),
    ).toStrictEqual([]);
  });

  it('makes every PUT, PATCH and DELETE versioned, except the two with no revision to compare', () => {
    const unconditional = changes.filter(
      ({ endpoint }) => endpoint.method !== 'POST' && !versioned.includes(endpoint.operationId),
    );
    expect(idsOf(unconditional)).toStrictEqual(unversionedWithoutRevision);
  });

  it('declares no 428 on a create except the delivery of an invitation, which names the revision it resends', () => {
    expect(
      idsOf(changes.filter((route) => route.endpoint.method === 'POST' && hasCode(route, 'ACTION_REVISION_REQUIRED'))),
    ).toStrictEqual([
      'cart-changes.confirm-price',
      'cart-changes.set-choice',
      'checkout-changes.consent-price',
      'checkout-changes.submit',
      'counterparty-invitation.deliver',
    ]);
  });

  /*
   * T4-12 / T3-22: revision and idempotency conflicts declared where they cannot occur, and the catalogue's 409s.
   * A route that can state no revision still declares ACTION_REVISION_CONFLICT.
   */
  it('lists every route that declares a revision conflict without a revision to conflict on (T4-12)', () => {
    const declaredWithoutRevision = idsOf(
      changes.filter((route) => hasCode(route, 'ACTION_REVISION_CONFLICT') && !versioned.includes(route.id)),
    );
    expect(declaredWithoutRevision).toStrictEqual([
      'cart-changes.add',
      'cart-changes.repeat-order',
      'cart-changes.transfer',
      'counterparty-access-change.grant',
      'counterparty-access-change.revoke',
      'counterparty-address-book.add',
      'counterparty-invitation.create',
      'invitation-acceptance.accept',
      'retail-address-book.add',
    ]);
    expect(idsExist(declaredWithoutRevision)).toStrictEqual([]);
  });

  it('keeps the 409 of the revision conflict (a repeated refused change, a change without If-Match) and the always-422 idempotency conflict in the catalogue (T3-22, T4-12)', () => {
    expect(statusesOfCode('ACTION_REVISION_CONFLICT')).toStrictEqual([409, 412]);
    expect(statusesOfCode('ACTION_IDEMPOTENCY_CONFLICT')).toStrictEqual([409, 422]);
  });
});

describe('Idempotent-Replayed and ETag declarations', () => {
  const lookup = 'commerce.customer-context.api.customer-change-commit';
  const lookupRoutes = routes.filter(({ endpoint }) => endpoint.annotations.ownerOperations.includes(lookup));
  const replayDeclared = routes.filter((route) => declaresHeader(route, 'idempotent-replayed'));

  it('asks the owner whether a change is recorded on exactly the 16 saved address and access routes (T2-8)', () => {
    expect(idsOf(lookupRoutes)).toStrictEqual([
      'counterparty-access-change.grant',
      'counterparty-access-change.revoke',
      'counterparty-address-book.add',
      'counterparty-address-book.clear-default-billing',
      'counterparty-address-book.clear-default-delivery',
      'counterparty-address-book.remove',
      'counterparty-address-book.set-default-billing',
      'counterparty-address-book.set-default-delivery',
      'counterparty-address-book.update',
      'retail-address-book.add',
      'retail-address-book.clear-default-billing',
      'retail-address-book.clear-default-delivery',
      'retail-address-book.remove',
      'retail-address-book.set-default-billing',
      'retail-address-book.set-default-delivery',
      'retail-address-book.update',
    ]);
    expect(idsOf(lookupRoutes.filter((route) => !declaresHeader(route, 'idempotent-replayed')))).toStrictEqual([]);
  });

  it('declares Idempotent-Replayed on those 16, the acceptance, the enrollment start, the preference set and the consent change (T2-9, T3-29)', () => {
    expect(replayDeclared).toHaveLength(20);
    expect(idsOf(replayDeclared.filter((route) => !lookupRoutes.includes(route)))).toStrictEqual([
      'customer-enrollments.start',
      'invitation-acceptance.accept',
      'retail-consent-change.change',
      'retail-payment-term-preference.set',
    ]);
  });

  it('declares no Idempotent-Replayed on the Cart and Checkout changes, the invitation create, delivery and revoke and the preference clear (T2-9)', () => {
    expect(idsOf(changes.filter((route) => !declaresHeader(route, 'idempotent-replayed')))).toStrictEqual([
      'cart-changes.add',
      'cart-changes.change',
      'cart-changes.confirm-price',
      'cart-changes.remove',
      'cart-changes.repeat-order',
      'cart-changes.set-choice',
      'cart-changes.transfer',
      'checkout-changes.consent-price',
      'checkout-changes.review',
      'checkout-changes.submit',
      'counterparty-invitation.create',
      'counterparty-invitation.deliver',
      'counterparty-invitation.revoke',
      'retail-payment-term-preference.clear',
    ]);
  });

  it('declares an ETag on exactly the twelve versioned reads, the Cart and its Checkout among them; the two lists that carry a revision have none (T3-20)', () => {
    expect(idsOf(reads.filter((route) => declaresHeader(route, 'etag')))).toStrictEqual([
      'carts.checkout-entry',
      'carts.read',
      'checkout.read',
      'counterparty-invitation-detail.read',
      'counterparty-payment-terms.read',
      'counterparty-profile.address-defaults.read',
      'counterparty-profile.address.read',
      'counterparty-profile.read',
      'retail-payment-terms.read',
      'retail-profile.address-defaults.read',
      'retail-profile.address.read',
      'retail-profile.read',
    ]);
    expect(
      idsOf(
        reads.filter(
          (route) =>
            ['counterparty-access.list', 'retail-consents.list'].includes(route.id) && declaresHeader(route, 'etag'),
        ),
      ),
    ).toStrictEqual([]);
  });

  it('declares an optional ETag on the acceptance although it never emits one (T4-12)', () => {
    expect(routeById('invitation-acceptance.accept').successes.get(200)?.headers).toStrictEqual([
      'etag',
      'idempotent-replayed',
    ]);
  });
});

describe('statuses a body states that the definition answers as one status (frozen deviations)', () => {
  it('answers 201 for every outcome of an access grant, ALREADY_ACTIVE and CONFLICT included (T2-6)', () => {
    expect(statusesOf(routeById('counterparty-access-change.grant'))).toStrictEqual([201]);
    const { outcome } = StorefrontCounterpartyAccessChangeGrantResponseSchema.fields;
    for (const stated of ['APPLIED', 'ALREADY_ACTIVE', 'CONFLICT']) {
      expect(Schema.is(outcome)(stated), stated).toBe(true);
    }
  });

  it('answers 201 for an address that was REUSED, on both address books (T3-19)', () => {
    const { outcome } = StorefrontRetailAddressBookAddResponseSchema.fields;
    expect(['ADDED', 'REUSED'].every((stated) => Schema.is(outcome)(stated))).toBe(true);
    for (const id of ['counterparty-address-book.add', 'retail-address-book.add']) {
      expect(statusesOf(routeById(id)), id).toStrictEqual([201]);
    }
  });
});

describe('nouns and selectors (T3-26)', () => {
  // Singular segments: singletons of their parent, and the two Variant facts. Every other static segment is plural.
  const singular = [
    'acceptance',
    'article-image',
    'availability',
    'billing',
    'checkout-entry',
    'context',
    'current',
    'delivery',
    'me',
    'payment-term-preference',
    'price',
    'price-confirmation',
    'price-consent',
    'repeat-order',
    'transfer',
  ];

  it('names every collection in the plural; the singular segments are exactly the listed singletons', () => {
    const segments = new Set(
      routes.flatMap(({ endpoint }) =>
        endpoint.path
          .split('/')
          .slice(3)
          .filter((segment) => segment !== '' && !segment.startsWith(':')),
      ),
    );
    expect([...segments].filter((segment) => !segment.endsWith('s')).toSorted()).toStrictEqual(singular);
  });

  it('requires a `scope` query on the invitation read, delivery and revoke, which select no behaviour', () => {
    expect(
      routes
        .filter(({ requiredQuery }) => requiredQuery.includes('scope'))
        .map(({ id }) => id)
        .toSorted(),
    ).toStrictEqual([
      'counterparty-invitation-detail.read',
      'counterparty-invitation.deliver',
      'counterparty-invitation.revoke',
    ]);
  });

  it('puts the acceptance of an invitation under a PUT of a singular sub-resource (T3-21)', () => {
    const { endpoint } = routeById('invitation-acceptance.accept');
    expect([endpoint.method, endpoint.path]).toStrictEqual([
      'PUT',
      '/storefront/v1/invitations/:invitationId/acceptance',
    ]);
  });
});

const declaring = (name: string) => routes.filter(({ headers }) => headers.has(name));
const requiring = (name: string) => routes.filter(({ headers }) => headers.get(name) === true);
/** How the edge's own route table judges each route: the form it admits the request as. */
const edgeForms = new Map(Object.entries(channelRoutes).map(([id, { form }]) => [id, form]));
const edgeFormOf = ({ id }: Route) => edgeForms.get(id);

/*
 * T2-4 and T2-5: the document states the request headers and the Bearer security the edge already enforces. Stating
 * them changed no answer (storefront-header-characterization pins every one); these hold the statement to the
 * definition's own schemas, the edge's route table and the versioned changes above.
 */
describe('the document states the request headers and the Bearer security (T2-4, T2-5)', () => {
  // The eight changes that read and validate an If-Match they never use (a malformed one is a 400): none names a revision.
  const readsIfMatchWithoutNeedingIt = [
    'cart-changes.add',
    'cart-changes.repeat-order',
    'cart-changes.transfer',
    'counterparty-access-change.grant',
    'counterparty-access-change.revoke',
    'counterparty-address-book.add',
    'counterparty-invitation.create',
    'customer-enrollments.start',
    'invitation-acceptance.accept',
    'retail-address-book.add',
  ];

  it('declares Bearer security, and only Bearer, on every operation', () => {
    expect(
      idsOf(routes.filter(({ security }) => JSON.stringify(security) !== JSON.stringify([['bearer']]))),
    ).toStrictEqual([]);
    expect(document.components?.securitySchemes).toMatchObject({ bearer: { scheme: 'Bearer', type: 'http' } });
    expect(Object.keys(document.components?.securitySchemes ?? {})).toStrictEqual(['bearer']);
  });

  it('keeps the two documentation routes out of the document', () => {
    const { docs, openApi } = storefrontDocumentationPaths;
    expect(Object.keys(document.paths).filter((path) => path === docs || path === openApi)).toStrictEqual([]);
  });

  it('declares Ontos-Channel as required, and traceparent and X-Correlation-Id as optional, on every operation', () => {
    expect(idsOf(requiring(storefrontHeaderNames.channel))).toStrictEqual(idsOf(routes));
    for (const name of [storefrontHeaderNames.traceparent, storefrontHeaderNames.correlationId]) {
      expect(idsOf(declaring(name)), name).toStrictEqual(idsOf(routes));
      expect(idsOf(requiring(name)), name).toStrictEqual([]);
    }
  });

  it('declares Idempotency-Key as required on every change and on no read', () => {
    expect(idsOf(requiring(storefrontHeaderNames.idempotencyKey))).toStrictEqual(idsOf(changes));
    expect(idsOf(declaring(storefrontHeaderNames.idempotencyKey))).toStrictEqual(idsOf(changes));
  });

  it('declares If-Match as required on every versioned change and on nothing else', () => {
    const versioned = changes.filter((route) => hasCode(route, 'ACTION_REVISION_REQUIRED'));
    expect(versioned).toHaveLength(24);
    expect(idsOf(requiring(storefrontHeaderNames.ifMatch))).toStrictEqual(idsOf(versioned));
    expect(idsOf(declaring(storefrontHeaderNames.ifMatch))).toStrictEqual(idsOf(versioned));
  });

  it('lists the changes that read an If-Match without declaring one, so an eighth fails here', () => {
    expect(idsExist(readsIfMatchWithoutNeedingIt)).toStrictEqual([]);
    expect(idsOf(changes.filter(({ headers }) => !headers.has(storefrontHeaderNames.ifMatch)))).toStrictEqual(
      readsIfMatchWithoutNeedingIt,
    );
  });

  it('declares Ontos-Customer-Session as required on every customer route, which the edge route table decides', () => {
    const publicRoutes = routes.filter((route) => ['publicAction', 'publicRead'].includes(edgeFormOf(route) ?? ''));
    expect(publicRoutes).toHaveLength(21);
    // The Cart and its Checkout take a customer session or none (Guest-or-customer form): optional there, never required.
    const guestOrCustomerRoutes = routes.filter((route) =>
      ['guestOrCustomerAction', 'guestOrCustomerRead'].includes(edgeFormOf(route) ?? ''),
    );
    expect(idsOf(guestOrCustomerRoutes)).toStrictEqual([
      'cart-changes.add',
      'cart-changes.change',
      'cart-changes.confirm-price',
      'cart-changes.remove',
      'cart-changes.repeat-order',
      'cart-changes.set-choice',
      'cart-changes.transfer',
      'carts.checkout-entry',
      'carts.read',
      'checkout-changes.consent-price',
      'checkout-changes.review',
      'checkout-changes.submit',
      'checkout.read',
      'checkout.submission',
    ]);
    expect(idsOf(requiring(storefrontHeaderNames.customerSession))).toStrictEqual(
      idsOf(routes.filter((route) => !publicRoutes.includes(route) && !guestOrCustomerRoutes.includes(route))),
    );
    expect(
      idsOf(guestOrCustomerRoutes.filter((route) => requiring(storefrontHeaderNames.customerSession).includes(route))),
    ).toStrictEqual([]);
    expect(
      idsOf(guestOrCustomerRoutes.filter((route) => !route.headers.has(storefrontHeaderNames.guestSession))),
    ).toStrictEqual([]);
    // Optional on enrollment, and on a Product listing where only a Retail selection requires it.
    expect(
      idsOf(declaring(storefrontHeaderNames.customerSession).filter((route) => publicRoutes.includes(route))),
    ).toStrictEqual([
      'customer-enrollments.start',
      'search.full',
      'search.list',
      'search.preview',
      'search.suggestions',
    ]);
    expect(
      idsOf(
        changes.filter((route) => edgeFormOf(route) !== 'customerAction' && !guestOrCustomerRoutes.includes(route)),
      ),
    ).toStrictEqual(['customer-enrollments.start']);
  });

  it('states each header inline, with no schema component the document would have to carry', () => {
    const headerSchemas = Object.values(document.paths).flatMap((item) =>
      Object.values(decodePathItem(item))
        // Demo divergence: the demo groups are held by their own tests.
        .filter(({ operationId }) => operationId === undefined || !isDemoStorefrontRoute(operationId))
        .flatMap(({ parameters = [] }) =>
          parameters.filter(({ in: place }) => place === 'header').map(({ schema }) => JSON.stringify(schema)),
        ),
    );
    expect(headerSchemas).toHaveLength(439);
    expect(headerSchemas.filter((schema) => schema.includes('$ref'))).toStrictEqual([]);
  });

  it('declares no header the edge does not read, and every header the definition names', () => {
    const declared = new Set(routes.flatMap(({ headers }) => [...headers.keys()]));
    expect([...declared].toSorted()).toStrictEqual(Object.values(storefrontHeaderNames).toSorted());
  });
});

const portalCreates = new Set([
  'portal-account-changes.enrollment-restart',
  'portal-account-changes.enrollment-resumption',
  'portal-account-changes.sign-in',
]);

/** A portal change answers 201 where it creates what `Location` names, 204 when it signs out and 200 otherwise. */
const portalStatusOf = ({ endpoint, id }: Route) => {
  if (endpoint.method === 'DELETE') {
    return 204;
  }
  return portalCreates.has(id) ? 201 : 200;
};

describe('the demo portal routes (demo divergence)', () => {
  const ids = idsOf(portalRoutes);
  const portalChanges = portalRoutes.filter(({ isChange }) => isChange);
  const portalReads = portalRoutes.filter(({ isChange }) => !isChange);

  it('states 18 routes under /storefront/v1/ with no verb in a path', () => {
    expect(ids).toHaveLength(18);
    expect(portalRoutes.every(({ endpoint }) => endpoint.path.startsWith('/storefront/v1/'))).toBe(true);
    const verbal = portalRoutes.flatMap((route) =>
      segmentsOf(route)
        .flatMap((segment) => segment.split('-'))
        .filter((word) => ['change', 'create', 'get', 'send', 'set', 'sign', 'update', 'verify'].includes(word)),
    );
    expect(verbal).toStrictEqual([]);
  });

  it('answers a create 201 with Location, any other POST 200 without one, a PUT 200 and the DELETE 204 without a body', () => {
    for (const route of portalChanges) {
      expect(statusesOf(route), route.id).toStrictEqual([portalStatusOf(route)]);
      expect(declaresHeader(route, 'location'), route.id).toBe(portalCreates.has(route.id));
      expect(declaresHeader(route, 'idempotent-replayed'), route.id).toBe(false);
    }
    expect(portalRoutes.find(({ id }) => id === 'portal-account-changes.sign-out')?.successes.get(204)?.body).toBe(
      false,
    );
  });

  it('requires an Idempotency-Key on every change and none on a read; the realm itself never answers a repeat', () => {
    for (const route of portalChanges) {
      expect(route.headers.get(storefrontHeaderNames.idempotencyKey), route.id).toBe(true);
      expect(hasCode(route, 'ACTION_IDEMPOTENCY_KEY_REQUIRED'), route.id).toBe(true);
      expect(hasCode(route, 'ACTION_REVISION_REQUIRED'), route.id).toBe(false);
      expect(route.headers.has(storefrontHeaderNames.ifMatch), route.id).toBe(false);
    }
    for (const route of portalReads) {
      expect(route.headers.has(storefrontHeaderNames.idempotencyKey), route.id).toBe(false);
      expect(
        [...route.codes].filter((code) => code.startsWith('ACTION_')),
        route.id,
      ).toStrictEqual([]);
    }
  });

  it('asks the catalogue page prices as the one portal question', () => {
    expect(idsOf(portalRoutes.filter(({ isQuestion: question }) => question))).toStrictEqual(['portal-account.prices']);
  });

  it('declares Ontos-Customer-Session optional on every portal route: the realm, not the edge, proves it', () => {
    for (const route of portalRoutes) {
      expect(route.headers.get(storefrontHeaderNames.customerSession), route.id).toBe(false);
    }
  });

  it('declares the realm cookies in Ontos-Portal-Set-Cookies on every answer', () => {
    for (const route of portalRoutes) {
      expect(declaresHeader(route, 'ontos-portal-set-cookies'), route.id).toBe(true);
    }
  });
});
