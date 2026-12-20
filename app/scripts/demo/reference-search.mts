import type { SeedClient } from './seed-client.mts';
import {
  ProjectionStatusSchema,
  ConfigurationRevisionsPageSchema,
} from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import { ProjectionWorkTupleSchema } from '../../verticals/commerce-search/shared/actions/request-search-projection-work.ts';
import { SearchConfigurationRevisionsRequestSchema } from '../../verticals/commerce-search/shared/apis/search-configuration-revisions.ts';
import {
  SaveStorefrontSearchConfigurationDraftPayloadSchema,
  SaveSearchConfigurationDraftResultSchema,
} from '../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import {
  ValidateStorefrontSearchConfigurationPayloadSchema,
  ValidateSearchConfigurationResultSchema,
} from '../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import {
  ActivateStorefrontSearchConfigurationPayloadSchema,
  ActivateStorefrontSearchConfigurationResultSchema,
} from '../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { isDeepStrictEqual } from 'node:util';
import type { Redacted } from 'effect';
import { HttpClientError } from 'effect/http';
import { Cause, Clock, Context, DateTime, Effect, Option, Schema } from 'effect';
import { ManageStorefrontReaderPayloadSchema } from '../../verticals/storefront-registry/shared/actions/manage-storefront-reader.ts';
import { executeManageStorefrontReaderWithAuthorization } from '../../verticals/storefront-registry/src/api/manage-storefront-reader-action-client.ts';
import { governedAction } from '../search-local/owner-call.mts';
import { signIn } from '../search-local/session.mts';
import { DemoSeedError } from './seed-client.mts';
import type { provisionReferenceSite } from './reference-site.mts';
import type { StaffSession } from '../search-local/session.mts';

const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const storefrontAppId = 'ontos-demo-reference';
const shellUrl = 'https://ontos.web-revolution.cz';
// demoId(tenantId, 'market:ONTOSDEMO-CZ') and its reference-site association.
const marketId = '567de350-9c42-8454-a484-8a8a609e30e3';
const associationId = '583ef395-8195-8fad-9f4e-f5b3fcb0a995';
const target = { languageTag: 'cs', marketId, storefrontAppId };
type Site = Effect.Success<ReturnType<typeof provisionReferenceSite>>;
interface Input {
  legalEntityId: string;
  password: Redacted.Redacted;
  readerPrincipalId: string;
  runId: string;
  shellUrl: string;
  storefrontAppId: string;
  storefrontApplicationId: string;
  tenantId: string;
}
const uuid = Schema.is(Schema.String.check(Schema.isUUID()));
const refuse = (reason: string) => new DemoSeedError({ reason });
const instant = (text: string) =>
  Option.match(DateTime.make(text), { onNone: () => Number.NaN, onSome: DateTime.toEpochMillis });
const current = (from: string, to: string | undefined, at: number) =>
  instant(from) <= at && (to === undefined || at < instant(to));
interface SiteScope {
  catalog: {
    associations: readonly (MarketScope & {
      associationRef: Identity;
      channel: string;
      marketDefinitionRevisionRef: Identity;
      storefrontRef: { appId: string; tenantId: string };
    })[];
    markets: readonly (MarketScope & {
      channels: readonly string[];
      definitionRevisionRef: Identity;
      lifecycle: string;
      marketCode: string;
      supportedLocales: readonly string[];
    })[];
  };
  registry: {
    applications: readonly {
      allowedChannels: readonly string[];
      allowedOrigins: readonly string[];
      effectiveInterval: Site['registry']['applications'][number]['effectiveInterval'];
      lifecycle: string;
      revision: number;
      storefrontAppId: string;
      storefrontApplicationRef: Identity;
    }[];
  };
}
interface Identity {
  resourceId: string;
  tenantId: string;
}
interface MarketScope {
  effectivePeriod: Site['catalog']['markets'][number]['effectivePeriod'];
  marketRef: Identity;
  sellingLegalEntityRef: Identity;
}
const checkMarket = (catalog: SiteScope['catalog'], at: number) => {
  const markets = catalog.markets.filter((row) => row.marketRef.resourceId === marketId);
  const links = catalog.associations.filter(
    (row) => row.storefrontRef.appId === storefrontAppId && row.channel === 'B2C',
  );
  const [market] = markets;
  const [link] = links;
  const matches = (row: MarketScope) =>
    row.marketRef.tenantId === tenantId &&
    row.sellingLegalEntityRef.tenantId === tenantId &&
    row.sellingLegalEntityRef.resourceId === legalEntityId &&
    current(row.effectivePeriod.startsAt, row.effectivePeriod.endsAt, at);
  return (
    markets.length === 1 &&
    market !== undefined &&
    matches(market) &&
    market.lifecycle === 'ACTIVE' &&
    market.marketCode === 'ONTOSDEMO-CZ' &&
    market.channels.includes('B2C') &&
    market.supportedLocales[0] === 'cs' &&
    links.length === 1 &&
    link !== undefined &&
    matches(link) &&
    link.associationRef.resourceId === associationId &&
    link.associationRef.tenantId === tenantId &&
    link.storefrontRef.tenantId === tenantId &&
    link.marketRef.resourceId === marketId &&
    isDeepStrictEqual(link.marketDefinitionRevisionRef, market.definitionRevisionRef)
  );
};

export const isReferenceSearchSite = (input: Omit<Input, 'password'>, { catalog, registry }: SiteScope, at: number) => {
  const apps = registry.applications.filter((row) => row.storefrontAppId === storefrontAppId);
  const [app] = apps;
  return (
    input.shellUrl === shellUrl &&
    input.tenantId === tenantId &&
    input.legalEntityId === legalEntityId &&
    input.storefrontAppId === storefrontAppId &&
    uuid(input.storefrontApplicationId) &&
    uuid(input.readerPrincipalId) &&
    uuid(input.runId) &&
    apps.length === 1 &&
    app !== undefined &&
    app.storefrontApplicationRef.resourceId === input.storefrontApplicationId &&
    app.storefrontApplicationRef.tenantId === tenantId &&
    app.lifecycle === 'ACTIVE' &&
    app.revision === 3 &&
    current(app.effectiveInterval.effectiveFrom, app.effectiveInterval.effectiveTo, at) &&
    isDeepStrictEqual(app.allowedOrigins, ['https://ontos-shop.web-revolution.cz']) &&
    isDeepStrictEqual(app.allowedChannels, ['B2C']) &&
    checkMarket(catalog, at)
  );
};
const verifyReader = (session: StaffSession, readerPrincipalId: string) =>
  Effect.gen(function* verify() {
    let offset = 0;
    let found = false;
    for (;;) {
      const page = yield* session.client.identity.listManagedApiKeys({
        payload: { limit: 100, offset, scope: 'tenant-managed' },
      });
      for (const row of page.items) {
        if (row.displayName !== 'ontos-demo-search-address-reader') {
          continue;
        }
        if (
          found ||
          row.principalId !== readerPrincipalId ||
          row.kind !== 'service' ||
          row.principalStatus !== 'active' ||
          row.key?.bindingStatus !== 'active' ||
          !row.key.enabled ||
          row.key.cleanupPending ||
          (row.key.expiresAt !== null && DateTime.toEpochMillis(row.key.expiresAt) <= (yield* Clock.currentTimeMillis))
        ) {
          return yield* refuse('Conflicting or inactive Demo address reader');
        }
        found = true;
      }
      if (page.nextOffset === null) {
        break;
      }
      if (page.nextOffset <= offset) {
        return yield* refuse('Invalid managed principal pagination');
      }
      offset = page.nextOffset;
    }
    if (!found) {
      return yield* refuse('Missing Demo address reader');
    }
    return found;
  });

// Two publications have identical payloads but must not replay each other. A transport retry
// reuses the step and the original status baseline, even if the worker has already finished.
export const referenceSearchStep = Context.Reference<string>('demo/reference-search/step', { defaultValue: () => '' });
const audience = 'commerce-search';
const ack = Schema.Struct({
  requestId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('PublicationRequestId')),
});
const building = new Set(['GROUP_GENERATION_REQUIRED', 'NO_ACTIVE_SLICE', 'PROFILE_GENERATION_REQUIRED']);
const publishTuple = (call: SeedClient['call'], runId: string, phase: string) =>
  Effect.gen(function* publishTupleWork() {
    const status = call(audience, '/reads/search-projection-status', Schema.Struct({}), {}, ProjectionStatusSchema);

    const before = new Set((yield* status).slices.flatMap((slice) => slice.runs.map((run) => run.runId)));
    const { requestId } = yield* call(
      audience,
      '/commerce-search/actions/publish-storefront-search',
      Schema.toEncoded(ProjectionWorkTupleSchema),
      target,
      ack,
      true,
    ).pipe(
      Effect.updateService(referenceSearchStep, () => `${runId}:${phase}`),
      Effect.retry({
        times: 1,
        while: (error) => HttpClientError.isHttpClientError(error) || Cause.isTimeoutError(error),
      }),
    );
    // Status has no request id or audience. This demonstrates fresh serving work, not guest visibility.
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const slices = (yield* status).slices.filter(
        (s) =>
          s.state !== 'RETIRED' &&
          s.storefrontAppId === storefrontAppId &&
          s.marketId === marketId &&
          s.languageTag === target.languageTag,
      );
      if (
        slices.length > 0 &&
        slices.every(
          (s) =>
            s.state === 'ACTIVE' &&
            s.freshness === 'READY' &&
            s.servingLaneId !== undefined &&
            s.lanes.some((l) => l.laneId === s.servingLaneId && l.state === 'SERVING') &&
            !s.runs.some((r) => r.status === 'RUNNING') &&
            s.runs.some((r) => r.status === 'ACTIVATED' && r.laneId === s.servingLaneId && !before.has(r.runId)),
        )
      ) {
        return requestId;
      }
      yield* Effect.sleep('2 seconds');
    }
    return yield* refuse('Reference Search did not reach a fresh serving lane');
  });
export const publishReferenceSearch = (call: SeedClient['call'], runId: string) =>
  Effect.gen(function* publishSearch() {
    yield* publishTuple(call, runId, 'initial');
    let expectedDraftVersion = 0;
    let expectedGeneration = 0;
    let cursor: string | undefined;
    do {
      const page = yield* call(
        audience,
        '/reads/search-configuration-revisions',
        SearchConfigurationRevisionsRequestSchema,
        cursor === undefined ? { limit: 100 } : { cursor, limit: 100 },
        ConfigurationRevisionsPageSchema,
      );
      for (const item of page.items) {
        if (item.kind === 'REVISION') {
          expectedDraftVersion = Math.max(expectedDraftVersion, item.revision.revisionNumber);
        }
        if (item.kind === 'ACTIVATION') {
          expectedGeneration = Math.max(expectedGeneration, item.activation.generation);
        }
      }
      cursor = page.next;
    } while (cursor !== undefined);
    const scope = { kind: 'STOREFRONT', storefrontAppId } as const;
    const { revisionId } = yield* call(
      audience,
      '/commerce-search/actions/save-storefront-search-configuration-draft',
      Schema.toEncoded(SaveStorefrontSearchConfigurationDraftPayloadSchema),
      {
        expectedDraftVersion,
        options: [
          {
            ...scope,
            options: { fullSearch: { categories: true, content: true }, priceAvailabilityPolicy: 'PRODUCT_LEVEL' },
          },
        ],
        target: scope,
      },
      SaveSearchConfigurationDraftResultSchema,
      true,
    );
    for (let attempt = 0; attempt <= 60; attempt += 1) {
      const verdict = yield* call(
        audience,
        '/commerce-search/actions/validate-storefront-search-configuration',
        Schema.toEncoded(ValidateStorefrontSearchConfigurationPayloadSchema),
        { expectedGeneration, revisionId, target: scope },
        ValidateSearchConfigurationResultSchema,
        true,
      ).pipe(Effect.updateService(referenceSearchStep, () => `${runId}:validate:${attempt}`));
      if (verdict.outcome === 'READY') {
        yield* call(
          audience,
          '/commerce-search/actions/activate-storefront-search-configuration',
          Schema.toEncoded(ActivateStorefrontSearchConfigurationPayloadSchema),
          {
            expectedGeneration,
            operation: { kind: 'ACTIVATE', revisionId, validationId: verdict.validationId },
            storefrontAppId,
          },
          ActivateStorefrontSearchConfigurationResultSchema,
          true,
        );
        return yield* publishTuple(call, runId, 'rebuild');
      }
      if (!verdict.problems.every((problem) => building.has(problem))) {
        return yield* refuse('Reference Search validation refused');
      }
      yield* Effect.sleep('1 second');
    }
    return yield* refuse('Reference Search configuration did not become ready');
  });

/** Run after reference product publication and canonical address setup. Use a fresh run UUID for each new publication. */
export const provisionReferenceSearch = (input: Input, site: Site, client: SeedClient) =>
  Effect.gen(function* provision() {
    if (!isReferenceSearchSite(input, site, yield* Clock.currentTimeMillis)) {
      return yield* refuse('Expected the current DEV Demo reference B2C site and Czech market');
    }
    const session = yield* Effect.acquireRelease(
      signIn('storefront', shellUrl, {
        email: 'demo-owner@ontos.web-revolution.cz',
        legalEntityId,
        password: input.password,
      }),
      (s) => s.client.authentication.signOut({}).pipe(Effect.ignore),
    );
    if (session.tenantId !== tenantId) {
      return yield* refuse('Unexpected Demo owner tenant');
    }
    const { readerPrincipalId, storefrontApplicationId } = input;
    yield* verifyReader(session, readerPrincipalId);
    const application = { storefrontAppId, storefrontApplicationId, tenantId };
    const grant = yield* governedAction({
      audience: 'storefront-registry',
      candidate: {
        application,
        expectedRevision: 0,
        operation: 'GRANT',
        purpose: 'SEARCH',
        readerPrincipalId,
        reason: 'DEV Demo reference Czech Search address reader',
      },
      execute: executeManageStorefrontReaderWithAuthorization,
      idempotencyKey: `${storefrontAppId}:${storefrontApplicationId}:SEARCH:${readerPrincipalId}`,
      phase: 'storefront',
      schema: ManageStorefrontReaderPayloadSchema,
      session,
      step: 'reference SEARCH reader',
    });
    const requestId = yield* publishReferenceSearch(client.call, input.runId);
    return { application, readerRevision: grant.revision, requestId, target };
  }).pipe(Effect.scoped);
