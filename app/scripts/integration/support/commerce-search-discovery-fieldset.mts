import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import { StorefrontApplicationIdSchema } from '../../../packages/storefront-registry-contracts/src/apis/current-storefront-application.ts';
import { discoveryContentFieldRevision } from './commerce-search-discovery-configuration.mts';
import type { DiscoveryContentFieldActivation } from './commerce-search-discovery-configuration.mts';
import { isDiscoveryContentDetail } from './commerce-search-discovery-content-detail.mts';
import {
  discoveryDefaultGroupOrder,
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryPrivateFacts,
  discoveryPublication,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import { isDiscoveryGroupPage, isDiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import type { DiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';
import type { DiscoveryTenantPair, DiscoveryTenantScope } from './commerce-search-discovery-tenants.mts';

interface Basis {
  readonly catalog: Parameters<typeof isDiscoveryGroupsProof>[1];
  readonly composition: { readonly revision: string };
  readonly englishProjectionRevision: string;
  readonly groupsProof: DiscoveryGroupsProof;
  readonly projectionRevision: string;
  readonly tenants: DiscoveryTenantPair;
}
type Page = Parameters<typeof isDiscoveryContentDetail>[1];
interface Input extends Basis {
  readonly activate: Effect.Effect<DiscoveryContentFieldActivation, unknown>;
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
  readonly page: Page;
  readonly secondBearer: Redacted.Redacted;
  readonly secondPage: Page;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryFieldsetProof'));
export type DiscoveryFieldsetProof = typeof Proof.Type;
const receipts = new WeakMap<object, Basis & { readonly revision: string; readonly snapshot: Basis['catalog'] }>();
export const discoveryFieldsetRevision = (proof: typeof Schema.Unknown.Type, input: Basis): string | null => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return saved !== undefined &&
    saved.catalog === input.catalog &&
    saved.groupsProof === input.groupsProof &&
    saved.projectionRevision === input.projectionRevision &&
    saved.englishProjectionRevision === input.englishProjectionRevision &&
    saved.composition.revision === input.composition.revision &&
    isDeepStrictEqual(saved.tenants, input.tenants) &&
    isDeepStrictEqual(saved.snapshot, input.catalog) &&
    isDiscoveryGroupsProof(input.groupsProof, input.catalog, input.projectionRevision)
    ? saved.revision
    : null;
};
const failure = () => new Error('D24: invalid discovery Content fieldset exchange');
const json = Schema.fromJsonString(Schema.JsonObject);
const uuid = Schema.is(Schema.String.check(Schema.isUUID(4)));
const validId = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
const fold = (text: string) => text.normalize('NFC').toLowerCase();
const scopeIds = (scope: DiscoveryTenantScope) => [
  scope.tenantId,
  scope.legalEntityId,
  scope.marketId,
  scope.clientId,
  scope.storefrontRegistrationId,
];
const pageIds = (page: Page) => [page.contentId, page.variantId, page.revisionId];
const title = 'Horní hrnek průvodce';
const useKey = 'discovery-mug-guide';
const language = 'cs-CZ';
const query = 'průvodce';

export const verifyDiscoveryFieldset = Effect.fn('Discovery.verifyFieldset')(function* verify(input: Input) {
  const { activate, catalog, d24BaseUrl, englishProjectionRevision, groupsProof, projectionRevision } = input;
  const snapshot = structuredClone(catalog);
  const composition = { revision: input.composition.revision };
  const tenants = structuredClone(input.tenants);
  const { first, second } = tenants;
  const page = { ...input.page };
  const secondPage = { ...input.secondPage };
  const a = Redacted.value(input.bearer);
  const b = Redacted.value(input.secondBearer);
  const revisions = [
    projectionRevision,
    englishProjectionRevision,
    second.projectionRevision,
    second.englishProjectionRevision,
  ];
  const ids = [...scopeIds(first), ...scopeIds(second), ...revisions.map((r) => r.split(':')[0] ?? '')];
  const pages = [...pageIds(page), ...pageIds(secondPage)];
  if (
    !isDiscoveryGroupsProof(groupsProof, catalog, projectionRevision) ||
    !isDiscoveryGroupPage(groupsProof, page) ||
    !revisions.every(servingRevision) ||
    !composition.revision.trim() ||
    !Schema.is(StorefrontApplicationIdSchema)(first.storefrontAppId) ||
    first.storefrontAppId !== second.storefrontAppId ||
    !ids.every(validId) ||
    !a.trim() ||
    !b.trim() ||
    a === b ||
    page.useKey !== useKey ||
    secondPage.useKey !== useKey ||
    !pages.every(validId) ||
    new Set([...ids, ...pages]).size !== ids.length + pages.length
  ) {
    return yield* Effect.fail(failure());
  }
  const secrets = [
    a,
    b,
    ...ids,
    first.storefrontAppId,
    snapshot.hidden,
    snapshot.hiddenVariant,
    first.deniedProductId,
    first.deniedVariantId,
    discoveryExpectedFacts['guest-czech-mug'][1].intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
    discoveryPublication.draftTitle,
    ...Object.values(discoveryPrivateFacts),
  ];
  const correlations = new Set<string>();
  const base = `${d24BaseUrl}/storefront/v1`;
  const exchange = Effect.fnUntraced(function* exchange(
    token: string,
    route: 'searches' | 'search-suggestions' | 'detail',
    visible: boolean,
  ) {
    const sent = randomUUID();
    const headers = { authorization: `Bearer ${token}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent };
    const detail = route === 'detail';
    const params = new URLSearchParams({ language });
    params.set('contentId', secondPage.contentId);
    const request = detail
      ? HttpClient.get(`${base}/contents/${useKey}?${params}`, { headers })
      : HttpBody.json({ locale: language, query }).pipe(
          Effect.flatMap((body) => HttpClient.post(`${base}/${route}`, { body, headers })),
        );
    const response = yield* request.pipe(Effect.withTracerEnabled(false), Effect.mapError(failure));
    const raw = yield* response.text.pipe(Effect.mapError(failure));
    const body = yield* Schema.decodeUnknownEffect(json)(raw).pipe(Effect.mapError(failure));
    const normalized = yield* Schema.encodeEffect(json)(body).pipe(Effect.mapError(failure));
    const h = response.headers;
    const received = h['x-correlation-id'];
    const fields = [raw, normalized, ...Object.keys(h), ...Object.values(h)].map(fold);
    const own = token === a ? page : secondPage;
    const other = token === a ? secondPage : page;
    const forbidden = [
      ...secrets,
      ...pageIds(other),
      ...(detail ? [] : [own.variantId, own.revisionId]),
      ...(visible ? [] : [own.contentId, title, useKey]),
    ];
    if (
      response.status !== 200 ||
      h['content-type']?.split(';')[0] !== 'application/json' ||
      h['cache-control'] !== 'no-store' ||
      h['authorization'] !== undefined ||
      h['set-cookie'] !== undefined ||
      h['www-authenticate'] !== undefined ||
      !uuid(received) ||
      correlations.has(fold(received)) ||
      (detail ? received !== sent : fold(received) === sent) ||
      forbidden.some((value) => fields.some((field) => field.includes(fold(value))))
    ) {
      return yield* Effect.fail(failure());
    }
    correlations.add(sent);
    correlations.add(fold(received));
    return body;
  });
  const observe = Effect.fnUntraced(function* observe(secondVisible: boolean) {
    for (const [token, own, visible] of [
      [a, page, true],
      [b, secondPage, secondVisible],
    ] as const) {
      const items = visible
        ? [{ contentId: own.contentId, language, link: discoveryUnavailableLink, name: title, useKey }]
        : [];
      // Without either searchable field the Content group is switched off, never an empty group that looks searched.
      const full = yield* exchange(token, 'searches', visible);
      if (
        !isDeepStrictEqual(full, {
          categories: { items: [], state: 'ready' },
          content: visible ? { items, state: 'ready' } : { state: 'disabled' },
          groupOrder: discoveryDefaultGroupOrder,
          products: { items: [], total: 0 },
          state: 'results',
        })
      ) {
        return yield* Effect.fail(failure());
      }
      const suggest = yield* exchange(token, 'search-suggestions', visible);
      const groups = [
        { group: 'PRODUCTS', items: [] },
        { group: 'CATEGORIES', items: [] },
      ];
      if (
        !isDeepStrictEqual(suggest, {
          groups: visible ? [...groups, { group: 'CONTENT', items }] : groups,
          state: 'suggestions',
        })
      ) {
        return yield* Effect.fail(failure());
      }
    }
    const detail = yield* exchange(b, 'detail', true);
    if (!isDiscoveryContentDetail(detail, secondPage, 'PAGE', title)) {
      return yield* Effect.fail(failure());
    }
    return detail;
  });
  const before = yield* observe(true);
  const activation = yield* activate.pipe(Effect.mapError(failure));
  const revision = discoveryContentFieldRevision(activation, { ...second, compositionRevision: composition.revision });
  if (revision === null || !isDeepStrictEqual(before, yield* observe(false))) {
    return yield* Effect.fail(failure());
  }
  const proof = Proof.make(Object.freeze({}));
  receipts.set(proof, {
    catalog,
    composition,
    englishProjectionRevision,
    groupsProof,
    projectionRevision,
    revision,
    snapshot,
    tenants,
  });
  if (discoveryFieldsetRevision(proof, input) === null) {
    return yield* Effect.fail(failure());
  }
  return proof;
});
