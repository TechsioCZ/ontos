import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import {
  readVerifiedGatewayRecovery,
  readVerifiedGatewayWorkload,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import {
  ActiveApplicationCompositionService,
  loadActiveApplicationComposition,
} from '@app/core-runtime/modules/active-application-composition';
import type { OperationalScope } from '@app/core-runtime';
import type { OpenSelectionPopulationResponseSchema } from '@app/commerce-cart-contracts/open-selection-population';
import { OpenSelectionPopulationEntrySchema } from '@app/commerce-cart-contracts/open-selection-population';
import {
  OPEN_SELECTION_POPULATION_V2_PAGE_BYTES,
  OpenSelectionPopulationV2EntrySchema,
  OpenSelectionPopulationV2RequestSchema,
  OpenSelectionPopulationV2ResponseSchema,
  openSelectionPopulationV2RevisionToken,
  openSelectionPopulationV2TokenMaterial,
} from '@app/commerce-cart-contracts/open-selection-population-v2';
import type {
  OpenSelectionPopulationV2Cursor,
  OpenSelectionPopulationV2Response,
} from '@app/commerce-cart-contracts/open-selection-population-v2';
import { executeOpenSelectionPopulationV2WithAuthorization } from '@app/commerce-cart-contracts/open-selection-population-v2/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { DateTime, Effect, Layer, Option, Schedule, Schema, Stream } from 'effect';
import { SecureRandom, WebCrypto } from 'effect/crypto';

import {
  CartOpenSelectionPopulationEvidenceSchema,
  CartOpenSelectionPopulationUnavailable,
} from '../shared/domain/catalog-open-selection-population.ts';
import { CartOpenSelectionPopulationService } from '../shared/domain/cart-open-selection-population-service.ts';
import {
  catalogOpenSelectionPopulationDeclarationKey,
  catalogOpenSelectionPopulationRequirementKey,
} from '../src/registered-workload-calls.ts';

const unavailable = (reason: string) =>
  new CartOpenSelectionPopulationUnavailable({ code: 'cart_open_selection_population_unavailable', reason });

/** Keeps the underlying failure on a non-enumerable `cause` so it is never serialized to callers. */
const unavailableBecause = (reason: string) => (cause: unknown) =>
  Object.defineProperty(unavailable(reason), 'cause', { value: cause });

const hexadecimalDigest = (bytes: Uint8Array) =>
  Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');

/**
 * A direct human catalog change relays the verified requester as itself. A registered Catalog workload (Symmy's
 * product import) forwards that workload assertion under the exact Cart read and conditional requirement declared by
 * the Catalog manifest, so Shell can prove the downstream call from the installed contracts.
 */
export const cartOpenSelectionPopulationDelegationSubject = (
  scope: OperationalScope,
  request: typeof OpenSelectionPopulationV2RequestSchema.Type,
): GatewayDelegationSubject => {
  const recovery = readVerifiedGatewayRecovery(scope);
  if (readVerifiedGatewayWorkload(scope) === undefined) {
    return { _tag: 'Assertion', scope };
  }
  const subject = {
    _tag: 'RegisteredAssertion' as const,
    declarationKey: catalogOpenSelectionPopulationDeclarationKey,
    operationRequirementKey: catalogOpenSelectionPopulationRequirementKey,
    scope,
  };
  return recovery === undefined ? subject : { ...subject, recoveryRequestHash: computeCanonicalValueHash(request) };
};

/** Decode the owner read and verify its complete canonical material before releasing Catalog evidence. */
export const verifyCartPopulation = Effect.fn('CatalogCartOpenSelectionPopulation.verify')(function* verify(
  population: typeof OpenSelectionPopulationResponseSchema.Type,
  tenantId: string,
) {
  if (population.tenantId !== tenantId) {
    return yield* unavailable('The Cart owner returned a population for a different Tenant');
  }
  const canonical = yield* OpenSelectionPopulationEntrySchema.pipe(
    Schema.Array,
    Schema.fromJsonString,
    Schema.encodeEffect,
  )(population.entries).pipe(Effect.mapError(unavailableBecause('The Cart population material is invalid')));
  const bytes = new TextEncoder().encode(canonical);
  if (bytes.length > 2_097_152) {
    return yield* unavailable('The Cart population exceeds its declared V1 material limit');
  }
  const hashed = yield* sha256Bytes(yield* WebCrypto.WebCrypto, bytes, '5 seconds').pipe(
    Effect.mapError(unavailableBecause('The Cart population material could not be verified')),
  );
  const digest = hexadecimalDigest(hashed);
  if (
    population.digest !== digest ||
    population.revisionToken !== `cart:v1:${tenantId}:${population.generation}:${digest}`
  ) {
    return yield* unavailable('The Cart population token does not bind its complete owner material');
  }
  return yield* Schema.decodeUnknownEffect(CartOpenSelectionPopulationEvidenceSchema)({
    complete: population.complete,
    observedAt: DateTime.formatIso(population.observedAt),
    revisionToken: population.revisionToken,
    selections: population.entries.map(({ selection, selectionId }) => ({ selection, selectionId })),
    tenantId: population.tenantId,
  }).pipe(Effect.mapError(unavailableBecause('The Cart population cannot be represented by the Catalog contract')));
});

/** A walk that observes two generations is restarted this many times, then refused. */
const MAX_WALK_ATTEMPTS = 3;
/** A walk longer than this many pages is refused rather than followed without end. */
const MAX_WALK_PAGES = 100_000;

class PopulationChanged extends Schema.TaggedError<PopulationChanged>()('CartPopulationChanged', {}) {}

/** Verify one V2 page: its Tenant and the digest over its own canonical material and size bound. */
export const verifyCartPopulationPage = Effect.fn('CatalogCartOpenSelectionPopulation.verifyPage')(function* verifyPage(
  page: OpenSelectionPopulationV2Response,
  tenantId: string,
) {
  if (page.tenantId !== tenantId) {
    return yield* unavailable('The Cart owner returned a population page for a different Tenant');
  }
  const canonical = yield* Schema.encodeEffect(
    OpenSelectionPopulationV2EntrySchema.pipe(Schema.Array, Schema.fromJsonString),
  )(page.entries).pipe(Effect.mapError(unavailableBecause('The Cart population page material is invalid')));
  const bytes = new TextEncoder().encode(canonical);
  if (bytes.length > OPEN_SELECTION_POPULATION_V2_PAGE_BYTES) {
    return yield* unavailable('The Cart population page exceeds its declared material limit');
  }
  const hashed = yield* sha256Bytes(yield* WebCrypto.WebCrypto, bytes, '5 seconds').pipe(
    Effect.mapError(unavailableBecause('The Cart population page could not be verified')),
  );
  if (page.pageDigest !== hexadecimalDigest(hashed)) {
    return yield* unavailable('The Cart population page digest does not bind its material');
  }
  return page;
});

type PopulationPageReader = (
  after: Option.Option<OpenSelectionPopulationV2Cursor>,
) => Effect.Effect<OpenSelectionPopulationV2Response, CartOpenSelectionPopulationUnavailable>;

/** A page after a cursor starts at the very next position of its Cart, or at the first position of a later Cart. */
const continuesAfter = (
  page: OpenSelectionPopulationV2Response,
  after: Option.Option<OpenSelectionPopulationV2Cursor>,
) => {
  const [head] = page.entries;
  if (Option.isNone(after)) {
    return true;
  }
  if (head === undefined) {
    return false;
  }
  const cartId = head.cartRef.resourceId;
  const cursor = after.value;
  return cartId === cursor.cartId
    ? head.position === cursor.position + 1
    : cartId > cursor.cartId && head.position === 0;
};

interface PopulationWalkState {
  readonly after: Option.Option<OpenSelectionPopulationV2Cursor>;
  readonly generation: Option.Option<string>;
  readonly index: number;
}

/**
 * Follow the pages of one complete V2 population. Every page must report the generation of the first one: a change,
 * transfer, close or expiry moves the generation, so a mixed walk raises `PopulationChanged` and is restarted by the
 * caller. Pages must continue exactly after the cursor they were asked for; any failure fails the whole read closed.
 */
export const walkCartPopulation = (readPage: PopulationPageReader, tenantId: string) => {
  const step = Effect.fn('CatalogCartOpenSelectionPopulation.walkStep')(function* walkStep(state: PopulationWalkState) {
    if (state.index >= MAX_WALK_PAGES) {
      return yield* unavailable('The Cart population has more pages than Catalog follows');
    }
    const page = yield* readPage(state.after).pipe(Effect.flatMap((read) => verifyCartPopulationPage(read, tenantId)));
    if (Option.isSome(state.generation) && page.generation !== state.generation.value) {
      return yield* new PopulationChanged();
    }
    if (!continuesAfter(page, state.after)) {
      return yield* unavailable('The Cart population page does not continue after its cursor');
    }
    const following = page.next.pipe(
      Option.map((cursor) => ({
        after: Option.some(cursor),
        generation: Option.some(page.generation),
        index: state.index + 1,
      })),
    );
    return [[page], following] as const;
  });
  return Stream.paginate({ after: Option.none(), generation: Option.none(), index: 0 }, step).pipe(Stream.runCollect);
};

/** Join the verified pages of one walk into the Catalog evidence; the token binds the generation and every page. */
export const cartPopulationEvidenceOfPages = Effect.fn('CatalogCartOpenSelectionPopulation.evidence')(
  function* evidenceOfPages(pages: readonly OpenSelectionPopulationV2Response[], tenantId: string) {
    const [first] = pages;
    if (first === undefined) {
      return yield* unavailable('The Cart population has no page');
    }
    const seen = new Set<string>();
    for (const entry of pages.flatMap(({ entries }) => entries)) {
      if (seen.has(entry.selectionId)) {
        return yield* unavailable('The Cart population repeats a selection identity across its pages');
      }
      seen.add(entry.selectionId);
    }
    const hashed = yield* sha256Bytes(
      yield* WebCrypto.WebCrypto,
      new TextEncoder().encode(openSelectionPopulationV2TokenMaterial(pages)),
      '5 seconds',
    ).pipe(Effect.mapError(unavailableBecause('The Cart population material could not be verified')));
    return yield* Schema.decodeUnknownEffect(CartOpenSelectionPopulationEvidenceSchema)({
      complete: true,
      observedAt: DateTime.formatIso(first.observedAt),
      revisionToken: openSelectionPopulationV2RevisionToken({
        digest: hexadecimalDigest(hashed),
        generation: first.generation,
        tenantId,
      }),
      selections: pages.flatMap(({ entries }) =>
        entries.map(({ selection, selectionId }) => ({ selection, selectionId })),
      ),
      tenantId,
    }).pipe(Effect.mapError(unavailableBecause('The Cart population cannot be represented by the Catalog contract')));
  },
);

/**
 * Read the complete population: walk its pages, bind them into the evidence, and read again from the start when a Cart
 * change moved the generation mid-walk. Repeated changes, like any failing page, fail the whole read closed.
 */
export const readCompleteCartPopulation = Effect.fn('CatalogCartOpenSelectionPopulation.readComplete')(
  function* readComplete(readPage: PopulationPageReader, tenantId: string) {
    const attempt = walkCartPopulation(readPage, tenantId).pipe(
      Effect.flatMap((pages) => cartPopulationEvidenceOfPages(pages, tenantId)),
    );
    return yield* Effect.retry(attempt, {
      schedule: Schedule.recurs(MAX_WALK_ATTEMPTS - 1),
      while: Schema.is(PopulationChanged),
    }).pipe(
      Effect.catchTag('CartPopulationChanged', () =>
        unavailable('The Cart population kept changing while it was read'),
      ),
    );
  },
);

/**
 * The production bridge calls the published Cart client with a fresh delegated Shell context that acts
 * for the Catalog action's subject. Configuration, composition and owner health are consulted lazily,
 * so an unavailable Cart cannot prevent unrelated Catalog operations from starting.
 */
export const cartOpenSelectionPopulationLive = Layer.effect(
  CartOpenSelectionPopulationService,
  Effect.gen(function* makeCartOpenSelectionPopulation() {
    const composition = yield* ActiveApplicationCompositionService;
    const crypto = yield* SecureRandom.SecureRandom;
    return {
      read: Effect.fn('CatalogCartOpenSelectionPopulation.read')(function* read(input: {
        readonly scope: OperationalScope;
        readonly tenantId: string;
      }) {
        const tenantId = yield* Schema.decodeUnknownEffect(OpenSelectionPopulationV2RequestSchema)({
          after: null,
          pageSize: null,
          tenantId: input.tenantId,
        }).pipe(
          Effect.map(({ tenantId: decoded }) => decoded),
          Effect.mapError(unavailableBecause('The requested Cart population Tenant is invalid')),
        );
        const readPage = Effect.fn('CatalogCartOpenSelectionPopulation.readPage')(function* readOnePage(
          after: Option.Option<OpenSelectionPopulationV2Cursor>,
        ) {
          const payload = { after, pageSize: Option.none<number>(), tenantId };
          const [snapshot, requestCorrelation] = yield* Effect.all(
            [
              loadActiveApplicationComposition(composition).pipe(
                Effect.mapError(unavailableBecause('The active Cart population composition is unavailable')),
              ),
              Effect.suspend(() => crypto.uuidV4()),
            ],
            { concurrency: 1 },
          );
          // This Tenant-wide read forbids Legal Entity scope, so no legal entity is requested. The Shell
          // verifies the subject's assertion; the receiving Cart owner checks the calling module (Catalog).
          const credential = yield* acquireDelegatedGatewayContext(
            {
              audience: 'commerce-cart',
              callingAppId: 'catalog',
              legalEntityScope: 'tenant',
              requestCorrelation,
              subject: cartOpenSelectionPopulationDelegationSubject(input.scope, payload),
            },
            crypto,
          ).pipe(Effect.mapError(unavailableBecause('The Cart population gateway credential could not be issued')));
          // The Shell names the Cart release's own API base, at the backend this composition approves for it.
          const apiUrl = new URL(credential.apiBaseUrl);
          const cart = snapshot.composition.modules.find(({ deployment }) => deployment.appId === 'commerce-cart');
          if (
            credential.compositionRevision !== snapshot.composition.revision ||
            cart === undefined ||
            apiUrl.href !== new URL('/commerce-cart-api', cart.backend.baseUrl).href
          ) {
            return yield* unavailable(
              'The Cart population credential does not name the expected owner and composition',
            );
          }
          const response = yield* executeOpenSelectionPopulationV2WithAuthorization(
            payload,
            credential.authorization,
            requestCorrelation,
            { baseUrl: apiUrl, compositionRevision: snapshot.composition.revision },
          ).pipe(Effect.mapError(unavailableBecause('The authoritative Cart population read is unavailable')));
          return yield* Schema.decodeUnknownEffect(Schema.toType(OpenSelectionPopulationV2ResponseSchema), {
            onExcessProperty: 'error',
          })(response).pipe(Effect.mapError(unavailableBecause('The Cart owner returned an invalid population page')));
        });
        return yield* readCompleteCartPopulation(readPage, tenantId);
      }),
    };
  }),
);
