import type { ReadServiceFactory, ScopedRoutineInvocationError, ScopedRoutineInvoker } from '@app/core-runtime';
import { PersistenceFailure, defineScopedRoutine } from '@app/core-runtime';
import {
  StorefrontApplicationIdSchema,
  StorefrontRegistryResourceIdSchema,
  StorefrontRegistryTenantIdSchema,
} from '@app/storefront-registry-contracts/current-storefront-application';
import { StorefrontRoutingSchema } from '@app/storefront-registry-contracts/storefront-host';
import {
  BindingAddressSchema,
  StorefrontApplicationHostSchema,
} from '@app/storefront-registry-contracts/storefront-application-hosts';
import type { StorefrontApplicationHostsRequest } from '@app/storefront-registry-contracts/storefront-application-hosts';
import { StorefrontApplicationIdentitySchema, isTargetOf } from '@app/storefront-url-contracts';
import type { StorefrontRouteTarget } from '@app/storefront-url-contracts';
import { decodeTargetReference, routeTargetOf } from '@app/storefront-url-contracts/consumer';
import { addressReadRoutine } from '../api/storefront-addresses.read.ts';
import { StorefrontAddressesRequestSchema } from '@app/storefront-url-contracts/storefront-addresses';
import { Predicate, Effect, Match, Option, Schema } from 'effect';

const HostsPayloadSchema = Schema.Union([
  Schema.TaggedStruct('bound', {
    hosts: Schema.Array(StorefrontApplicationHostSchema),
    lifecycle: Schema.Literals(['ACTIVE', 'DRAFT', 'NOT_EFFECTIVE', 'RETIRED', 'SUSPENDED']),
    routing: Schema.optionalKey(StorefrontRoutingSchema),
    storefrontAppId: StorefrontApplicationIdSchema,
    storefrontApplicationId: StorefrontRegistryResourceIdSchema,
    tenantId: StorefrontRegistryTenantIdSchema,
  }),
  Schema.TaggedStruct('not_bound', {}),
]);
const RowSchema = Schema.Struct({ payload: Schema.Unknown });

const readHostsRoutine = defineScopedRoutine({
  name: 'read_storefront_application_hosts',
  ownerModuleKey: 'commerce.storefront-registry',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: RowSchema,
  routineKey: 'storefront-application-hosts.read',
  schema: 'storefront_registry',
});

type BoundPayload = Extract<typeof HostsPayloadSchema.Type, { readonly _tag: 'bound' }>;
export type StorefrontApplicationHosts = Omit<BoundPayload, '_tag'> & {
  readonly address?: typeof BindingAddressSchema.Type;
  readonly destinations?: readonly (typeof BindingAddressSchema.Type)[];
};

export interface StorefrontApplicationHostsPersistence {
  readonly load: (
    request: StorefrontApplicationHostsRequest & {
      readonly principalId: string;
    },
  ) => Effect.Effect<Option.Option<StorefrontApplicationHosts>, PersistenceFailure>;
}

const unavailable = (cause: unknown): PersistenceFailure =>
  new PersistenceFailure({ cause, reason: 'Storefront host authority is temporarily unavailable' });

type Lookup = NonNullable<StorefrontApplicationHostsRequest['lookup']>;
type Answer = typeof BindingAddressSchema.Type;
const unknown = { _tag: 'UNKNOWN' } as const;

const targetOf = (
  target: StorefrontRouteTarget,
  channel: Lookup['channel'],
): Extract<Answer, { _tag: 'FOUND' }>['target'] | null =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: ({ contentRef, kind, pageUse: { subject, useKey }, scope }) => {
        if (scope.kind !== 'TENANT' && scope.channel !== channel) {
          return null;
        }
        if (subject !== undefined && subject.resourceType !== 'commerce.catalog.product') {
          return null;
        }
        const base = { contentId: contentRef.resourceId, contentScope: scope.kind, kind, useKey };
        return subject === undefined ? base : { ...base, productId: subject.resourceId };
      },
      HOMEPAGE: ({ kind }) => ({ kind }),
      PRODUCT: ({ kind, productRef }) => ({ kind, productId: productRef.resourceId }),
      PRODUCT_CATEGORY: ({ categoryRef, kind }) => ({ categoryId: categoryRef.resourceId, kind }),
    }),
  );

type Identity = typeof StorefrontApplicationIdentitySchema.Type;
const selectorQuery = (application: Identity, { language, selector }: Lookup, current: (host: string) => boolean) => {
  if (Predicate.isTagged(selector, 'ADDRESS')) {
    return current(selector.host) ? selector : null;
  }
  const built = decodeTargetReference(selector.reference).pipe(
    Option.flatMap((target) => routeTargetOf(application, target)),
  );
  if (Option.isNone(built) || built.value.selection !== undefined || !isTargetOf(application, built.value.target)) {
    return null;
  }
  return { _tag: 'TARGET', language, target: built.value.target } as const;
};

const readAddress = Effect.fn('StorefrontRegistry.readAddress')(function* read(
  transaction: ScopedRoutineInvoker,
  application: Identity,
  query: NonNullable<ReturnType<typeof selectorQuery>>,
  language: string,
  includeAlternates: boolean,
) {
  const request = Schema.decodeUnknownOption(StorefrontAddressesRequestSchema)({ application, query });
  if (Option.isNone(request)) {
    return null;
  }
  const [row] = yield* transaction
    .invoke(addressReadRoutine, [{ ...request.value, alternateLanguage: language, includeAlternates }])
    .pipe(Effect.mapError(unavailable));
  if (row === undefined || !(Predicate.isTagged(row.payload, 'FOUND') || Predicate.isTagged(row.payload, 'UNKNOWN'))) {
    return yield* unavailable('Missing address answer');
  }
  return row.payload;
});

const projectAddress = (
  application: Identity,
  { channel, language, selector }: Lookup,
  result: Effect.Success<ReturnType<typeof readAddress>>,
  current: (host: string) => boolean,
): Answer => {
  if (
    !Predicate.isTagged(result, 'FOUND') ||
    result.address.language !== language ||
    !isTargetOf(application, result.address.target)
  ) {
    return unknown;
  }
  const { address, canonical } = result;
  const target = targetOf(address.target, channel);
  if (target === null || address.disposition === 'RESERVED') {
    return unknown;
  }
  if (address.disposition === 'GONE') {
    return Predicate.isTagged(selector, 'ADDRESS') && selector.host === address.host ? { _tag: 'GONE' } : unknown;
  }
  if (canonical === undefined || !current(canonical.host) || canonical.language !== language) {
    return unknown;
  }
  const disposition =
    Predicate.isTagged(selector, 'ADDRESS') && selector.host !== canonical.host && address.disposition === 'CANONICAL'
      ? 'PERMANENT'
      : address.disposition;
  return {
    _tag: 'FOUND',
    disposition,
    host: canonical.host,
    path: canonical.path,
    // A page compares this snapshot across languages whose canonical rows were created at different times.
    revision: result.revision,
    target,
  };
};

const resolveBinding = Effect.fn('StorefrontRegistry.resolveBinding')(function* resolve(
  transaction: ScopedRoutineInvoker,
  bound: StorefrontApplicationHosts,
  lookup: Lookup,
): Effect.fn.Return<Answer, PersistenceFailure> {
  const { language } = lookup;
  const route = bound.routing?.languages.find((entry) => entry.enabled && entry.language === language);
  const current = (host: string) => bound.hosts.some((h) => h.state === 'CURRENT' && h.host === host);
  if (bound.lifecycle !== 'ACTIVE' || route === undefined || !current(route.preferredHost)) {
    return unknown;
  }
  const application = yield* Schema.decodeUnknownEffect(StorefrontApplicationIdentitySchema)(bound).pipe(
    Effect.mapError(unavailable),
  );
  const query = selectorQuery(application, lookup, current);
  if (query === null) {
    return unknown;
  }
  const result = yield* readAddress(transaction, application, query, language, lookup.alternates === true);
  const primary = projectAddress(application, lookup, result, current);
  if (lookup.alternates !== true || !Predicate.isTagged(primary, 'FOUND') || !Predicate.isTagged(result, 'FOUND')) {
    return primary;
  }
  if (result.alternates === undefined) {
    return yield* unavailable('Registry did not return the requested alternate inventory');
  }
  const enabled = new Set(
    bound.routing?.languages.flatMap((entry) =>
      entry.enabled && current(entry.preferredHost) ? [entry.language] : [],
    ),
  );
  const alternates = result.alternates.filter((entry) => enabled.has(entry.language) && current(entry.host));
  if (
    alternates.some((entry) => entry.language === language) ||
    new Set(alternates.map((entry) => entry.language)).size !== alternates.length
  ) {
    return yield* unavailable('Registry returned ambiguous language assignments');
  }
  return yield* Schema.decodeUnknownEffect(BindingAddressSchema)({ ...primary, alternates }).pipe(
    Effect.mapError(unavailable),
  );
});

export const storefrontApplicationHostsPersistence = (
  transaction: ScopedRoutineInvoker,
): StorefrontApplicationHostsPersistence => ({
  load: (request) =>
    transaction.invoke(readHostsRoutine, [{ principalId: request.principalId }]).pipe(
      Effect.mapError((cause: ScopedRoutineInvocationError) => unavailable(cause)),
      Effect.flatMap(([row]) =>
        row === undefined
          ? Effect.fail(unavailable('The Storefront Registry owner routine returned no host answer'))
          : Schema.decodeUnknownEffect(HostsPayloadSchema)(row.payload).pipe(Effect.mapError(unavailable)),
      ),
      Effect.map((payload) =>
        Match.value(payload).pipe(
          Match.tag('bound', ({ _tag, ...bound }) => Option.some(bound)),
          Match.tag('not_bound', () => Option.none<StorefrontApplicationHosts>()),
          Match.exhaustive,
        ),
      ),
      Effect.flatMap((bound) => {
        const { products } = request;
        if (Option.isSome(bound) && products !== undefined) {
          const binding = bound.value;
          const routes =
            binding.routing?.languages.filter(
              (route) =>
                route.enabled &&
                (products.language === undefined || route.language === products.language) &&
                (products.locale === undefined || route.catalogLocale === products.locale),
            ) ?? [];
          const [route] = routes;
          if (route === undefined || routes.length !== 1) {
            return Effect.succeed(Option.some({ ...binding, destinations: [] }));
          }
          return Effect.forEach(
            [...new Set(products.ids)],
            (id) =>
              resolveBinding(transaction, binding, {
                channel: products.channel,
                language: route.language,
                selector: { _tag: 'TARGET', reference: `product:${id}` },
              }),
            { concurrency: 1 },
          ).pipe(Effect.map((destinations) => Option.some({ ...binding, destinations })));
        }
        if (Option.isNone(bound) || request.lookup === undefined) {
          return Effect.succeed(bound);
        }
        return resolveBinding(transaction, bound.value, request.lookup).pipe(
          Effect.map((address) => Option.some({ ...bound.value, address })),
        );
      }),
    ),
});

export const storefrontApplicationHostsPersistenceForScope: ReadServiceFactory<
  StorefrontApplicationHostsPersistence
> = (transaction) => Effect.succeed(storefrontApplicationHostsPersistence(transaction));
