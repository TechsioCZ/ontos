import { Context, Option, Record, Schema } from 'effect';
import { HttpApi, OpenApi } from 'effect/http-api';
import type { HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import type { StorefrontProblemCode } from './error-catalogue.ts';
import type { StorefrontChannel } from './request-headers.ts';

/*
 * The facts of a Storefront API endpoint that HTTP has no place for (ADR-0037, decision 1), as a typed annotation of
 * its HttpApi group keyed by endpoint name. The OpenAPI document carries them as each operation's `x-ontos-*`
 * extensions; the consumer route tables and the compatibility baseline read them back with `readStorefrontEndpoints`.
 */

/**
 * Who calls an endpoint: an anonymous visitor of the storefront, a Retail customer or a Counterparty representative.
 * Demo divergence: `portal` is a demo storefront's shopper whose portal session, if any, the Commerce Portal realm proves
 * itself (`portal-realm.ts`); the edge handles it as a visitor.
 */
export const StorefrontActorSchema = Schema.Literals(['b2b', 'guest', 'portal', 'retail']);
export type StorefrontActor = typeof StorefrontActorSchema.Type;

/** The methods of the Storefront API: reads, and the creates, sets, partial changes and removals of ADR-0037. */
const StorefrontEndpointMethodSchema = Schema.Literals(['DELETE', 'GET', 'PATCH', 'POST', 'PUT']);
export type StorefrontEndpointMethod = typeof StorefrontEndpointMethodSchema.Type;
const isStorefrontEndpointMethod = Schema.is(StorefrontEndpointMethodSchema);

export interface StorefrontAudienceFacts {
  readonly actors: readonly StorefrontActor[];
  readonly channels: readonly StorefrontChannel[];
}

/** One composed test and the #1427 acceptance rows it asserts; the path is relative to the application root. */
export interface StorefrontAcceptanceTest {
  readonly file: string;
  readonly rows: readonly string[];
}

/** The composed tests that prove an endpoint; the negative ones prove its refusals. */
export interface StorefrontAcceptanceFacts {
  readonly negative: readonly StorefrontAcceptanceTest[];
  readonly positive: readonly StorefrontAcceptanceTest[];
}

/** An optional part of an available answer that still waits on an owner and answers a notice meanwhile. */
export interface StorefrontWaitingComponent {
  readonly component: 'availability' | 'price';
  readonly ownerIssues: readonly number[];
}

/**
 * Whether an endpoint can be relied on, and what it waits on. The state informs the consumer only: every defined
 * endpoint stays mounted, and per-Tenant module activation is the publication gate (AD-11).
 */
export interface StorefrontAvailabilityFacts {
  /** Open owner issues the endpoint waits on; never empty exactly when the state is `blocked-on-owner`. */
  readonly ownerIssues: readonly number[];
  readonly state: 'available' | 'blocked-on-owner';
  readonly waitingComponents: readonly StorefrontWaitingComponent[];
}

/** The facts of one endpoint that HTTP has no place for, as its group's annotation states them. */
export interface StorefrontEndpointAnnotationFacts {
  /** The composed tests that prove the endpoint and the #1427 rows they assert. */
  readonly acceptance: StorefrontAcceptanceFacts;
  /** The actors and Channels the endpoint serves. */
  readonly audience: StorefrontAudienceFacts;
  readonly availability: StorefrontAvailabilityFacts;
  /** Every public refusal the endpoint can answer, sorted. */
  readonly errorCodes: readonly StorefrontProblemCode[];
  /** The owner Reads and Actions one request may call, in call order. */
  readonly ownerOperations: readonly string[];
  /** The owner permissions the endpoint is decided with, in the owners' words. */
  readonly permission: string;
}

/** The annotations every Storefront API endpoint must carry: its facts, and its purpose as the OpenAPI description. */
export interface StorefrontEndpointAnnotations extends StorefrontEndpointAnnotationFacts {
  readonly purpose: string;
}

/**
 * The annotations of every endpoint of one group, keyed by endpoint name. They are a group annotation because the
 * platform's API baseline accepts an endpoint only as a plain `HttpApiEndpoint.<method>(...)` declaration.
 */
export class StorefrontEndpointsAnnotation extends Context.Service<
  StorefrontEndpointsAnnotation,
  Readonly<Record<string, StorefrontEndpointAnnotations>>
>()('@app/commerce-storefront-api-contracts/annotations/StorefrontEndpointsAnnotation') {}

/** What the author of an endpoint states; the availability state follows from the owner issues. */
export interface StorefrontEndpointFacts {
  readonly acceptance: StorefrontAcceptanceFacts;
  readonly audience: StorefrontAudienceFacts;
  readonly errorCodes: readonly StorefrontProblemCode[];
  /** Open owner issues the endpoint waits on; empty when it is available. */
  readonly ownerIssues: readonly number[];
  readonly ownerOperations: readonly [string, ...string[]];
  readonly permission: string;
  /** What the endpoint is for, as the consumer reads it; the OpenAPI description. */
  readonly purpose: string;
  readonly waitingComponents: readonly StorefrontWaitingComponent[];
}

const byNumber = (left: number, right: number) => left - right;

const endpointAnnotations = (facts: StorefrontEndpointFacts): StorefrontEndpointAnnotations => ({
  acceptance: facts.acceptance,
  audience: facts.audience,
  availability: {
    ownerIssues: [...new Set(facts.ownerIssues)].toSorted(byNumber),
    state: facts.ownerIssues.length === 0 ? 'available' : 'blocked-on-owner',
    waitingComponents: facts.waitingComponents,
  },
  errorCodes: [...new Set(facts.errorCodes)].toSorted(),
  ownerOperations: facts.ownerOperations,
  permission: facts.permission,
  purpose: facts.purpose,
});

/** The facts of a group's endpoints, one entry per endpoint name: a missing or an extra name is a type error. */
export type StorefrontGroupFacts<Endpoints extends readonly HttpApiEndpoint.Constraint[]> = Readonly<
  Record<HttpApiEndpoint.Identifier<Endpoints[number]>, StorefrontEndpointFacts>
>;

/**
 * The group annotation of a Storefront API group, for `HttpApiGroup.annotateMerge`: the facts of each endpoint the
 * group adds from `endpoints`, by name. The OpenAPI document states them as each operation's description and
 * `x-ontos-*` extensions (`storefrontOpenApiAnnotations`), so nothing is stated twice.
 */
export const storefrontEndpoints = <const Endpoints extends readonly HttpApiEndpoint.Constraint[]>(
  endpoints: Endpoints,
  facts: StorefrontGroupFacts<Endpoints>,
) => {
  const byName: Readonly<Record<string, StorefrontEndpointFacts>> = facts;
  return Context.make(
    StorefrontEndpointsAnnotation,
    Object.fromEntries(
      endpoints.flatMap(({ identifier }) => {
        const stated = byName[identifier];
        return stated === undefined ? [] : [[identifier, endpointAnnotations(stated)] as const];
      }),
    ),
  );
};

/** The OpenAPI annotations of one Storefront API endpoint: its purpose as the description, its facts as extensions. */
export const storefrontOpenApiAnnotations = (
  { purpose, ...facts }: StorefrontEndpointAnnotations,
  budget: number | undefined,
) => {
  const limits: Record<string, number> = {};
  if (budget !== undefined) {
    limits['x-ontos-owner-attempt-budget'] = budget;
  }
  return Context.make(OpenApi.Description, purpose).pipe(
    Context.add(OpenApi.Override, {
      'x-ontos-acceptance': facts.acceptance,
      'x-ontos-audience': facts.audience,
      'x-ontos-availability': facts.availability,
      'x-ontos-error-codes': facts.errorCodes,
      ...limits,
      'x-ontos-owner-operations': facts.ownerOperations,
      'x-ontos-permission': facts.permission,
    }),
  );
};

/** One endpoint of the Storefront API as its definition states it. */
export interface StorefrontEndpoint {
  readonly annotations: StorefrontEndpointAnnotations;
  readonly group: string;
  readonly method: StorefrontEndpointMethod;
  readonly name: string;
  /** `<group>.<endpoint>`, the OpenAPI operation id and the key of the compatibility baseline. */
  readonly operationId: string;
  /** Relative to the mount prefix of the API, with `:name` path selectors. */
  readonly path: string;
  readonly schemas: {
    readonly errors: readonly Schema.Top[];
    readonly headers: Schema.Top | undefined;
    readonly params: Schema.Top | undefined;
    readonly payload: readonly Schema.Top[];
    readonly query: Schema.Top | undefined;
    readonly successes: readonly Schema.Top[];
  };
  /** The major version of the path, `/storefront/v<version>/`. */
  readonly version: number;
}

/**
 * What a gap misses: the facts of the endpoint, its purpose, a Storefront API method or a versioned path; or, as
 * `endpoint`, the endpoint itself, when a group states facts for a name it does not add.
 */
const StorefrontEndpointGapKindSchema = Schema.Literals(['endpoint', 'facts', 'method', 'path', 'purpose']);
type StorefrontEndpointGapKind = typeof StorefrontEndpointGapKindSchema.Type;

/** A Storefront API endpoint the definition does not fully state; an `endpoint` gap has no method or path. */
export interface StorefrontEndpointGap {
  readonly method: string;
  readonly missing: readonly StorefrontEndpointGapKind[];
  readonly operationId: string;
  readonly path: string;
}

/** What an HttpApi states of the Storefront API: the fully stated endpoints, and the gaps of the others. */
export interface StorefrontDefinition {
  readonly endpoints: readonly StorefrontEndpoint[];
  readonly gaps: readonly StorefrontEndpointGap[];
}

/** Every endpoint whose path starts with this belongs to the Storefront API; the rest of the edge does not. */
const STOREFRONT_PATH = '/storefront/';
const versionedPath = /^\/storefront\/v(?<version>[1-9]\d*)\//u;

/**
 * Whether an endpoint is an operation of the Storefront API: under its path, in a group the OpenAPI document does not
 * exclude. The edge's documentation routes share the path and are excluded from the document they serve.
 */
export const isStorefrontOperation = ({
  endpoint,
  group,
}: {
  readonly endpoint: HttpApiEndpoint.Top;
  readonly group: HttpApiGroup.Top;
}): boolean => endpoint.path.startsWith(STOREFRONT_PATH) && !Context.get(group.annotations, OpenApi.Exclude);

const byOperation = (left: { readonly operationId: string }, right: { readonly operationId: string }) =>
  left.operationId.localeCompare(right.operationId);

/**
 * Lists every Storefront API endpoint of an HttpApi with its method, path, schemas and annotations. An endpoint that
 * its group states no facts for, with an empty purpose, no versioned `/storefront/v<n>/` path or another method is
 * reported as a gap instead, and so are facts a group states for an endpoint it does not add.
 */
export const readStorefrontEndpoints = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
): StorefrontDefinition => {
  const endpoints: StorefrontEndpoint[] = [];
  const gaps: StorefrontEndpointGap[] = [];
  HttpApi.reflect(api, {
    onEndpoint: ({ endpoint, errors, group, successes }) => {
      const operationId = `${group.identifier}.${endpoint.identifier}`;
      const annotations = Context.getOption(group.annotations, StorefrontEndpointsAnnotation).pipe(
        Option.flatMap((byName) => Record.get(byName, endpoint.identifier)),
      );
      const version = versionedPath.exec(endpoint.path)?.groups?.['version'];
      const { method } = endpoint;
      if (
        version === undefined ||
        !isStorefrontEndpointMethod(method) ||
        Option.isNone(annotations) ||
        annotations.value.purpose === ''
      ) {
        const missing: readonly StorefrontEndpointGapKind[] = [
          ...(version === undefined ? (['path'] as const) : []),
          ...(isStorefrontEndpointMethod(method) ? [] : (['method'] as const)),
          ...(Option.isNone(annotations) ? (['facts'] as const) : []),
          ...(Option.isSome(annotations) && annotations.value.purpose === '' ? (['purpose'] as const) : []),
        ];
        gaps.push({ method, missing, operationId, path: endpoint.path });
        return;
      }
      endpoints.push({
        annotations: annotations.value,
        group: group.identifier,
        method,
        name: endpoint.identifier,
        operationId,
        path: endpoint.path,
        schemas: {
          errors: [...errors.values()].flat(),
          headers: endpoint.headers,
          params: endpoint.params,
          payload: [...endpoint.payload.values()].flatMap(({ schemas }) => schemas),
          query: endpoint.query,
          successes: [...successes.values()].flat(),
        },
        version: Number(version),
      });
    },
    onGroup: ({ group }) => {
      const stated = Context.getOption(group.annotations, StorefrontEndpointsAnnotation);
      for (const name of Option.isSome(stated) ? Object.keys(stated.value) : []) {
        if (!Object.hasOwn(group.endpoints, name)) {
          gaps.push({ method: '', missing: ['endpoint'], operationId: `${group.identifier}.${name}`, path: '' });
        }
      }
    },
    predicate: isStorefrontOperation,
  });
  return { endpoints: endpoints.toSorted(byOperation), gaps: gaps.toSorted(byOperation) };
};
