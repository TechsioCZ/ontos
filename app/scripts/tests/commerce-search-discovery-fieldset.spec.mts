import { randomUUID } from 'node:crypto';
import { Effect, Layer, Match, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientResponse } from 'effect/http';
import { expect } from 'effect-rstest';
import { activateDiscoveryContentField } from '../integration/support/commerce-search-discovery-configuration.mts';
import { verifyDiscoveryFieldset } from '../integration/support/commerce-search-discovery-fieldset.mts';
import { discoveryOwnerActionLayer } from '../integration/support/commerce-search-discovery-owner-facts.mts';
import { groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';

type Input = Omit<
  Parameters<typeof verifyDiscoveryFieldset>[0],
  'bearer' | 'secondBearer' | 'page' | 'secondPage' | 'activate' | 'd24BaseUrl'
>;
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const language = 'cs-CZ';
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const name = 'Horní hrnek průvodce';
const {
  bearer,
  content: { page },
  d24BaseUrl,
} = groupFixture;
const secondBearer = Redacted.make('offline-second-bearer');
const actions = [
  'save-storefront-search-configuration-draft',
  'validate-storefront-search-configuration',
  'activate-storefront-search-configuration',
];

export const runFieldset = Effect.fnUntraced(function* runFieldset(
  input: Input,
  change: (index: number, reply: Reply) => Reply = (_index, reply) => reply,
) {
  const secondPage = {
    contentId: randomUUID(),
    revisionId: randomUUID(),
    useKey: page.useKey,
    variantId: randomUUID(),
  };
  const { storefrontAppId, tenantId } = input.tenants.second;
  const target = { kind: 'STOREFRONT', storefrontAppId };
  const refusedRevisionId = randomUUID();
  const refusedValidationId = randomUUID();
  const revisionId = randomUUID();
  const validationId = randomUUID();
  // A new Tenant's current defaults search the Content title and text: only both off leave the group unmatchable.
  const titleOff = {
    fields: [
      { enabled: false, key: { kind: 'CONTENT_TITLE' } },
      { enabled: false, key: { kind: 'CONTENT_TEXT' } },
    ],
  };
  // Content title off with the Content group on is refused first. Only the draft that also disables the group activates.
  const receipts = [
    { draftVersion: 1, revisionId: refusedRevisionId },
    {
      observedGeneration: 0,
      outcome: 'BLOCKED',
      problems: ['UNMATCHABLE_GROUP'],
      revisionId: refusedRevisionId,
      validationId: refusedValidationId,
      warnings: [],
    },
    {
      _tag: 'ActivateStorefrontSearchConfigurationActionConflictProblem',
      code: 'stale_validation',
      detail: 'The Action conflicts with current state.',
      status: 409,
      title: 'Action conflict',
      type: 'https://ontos.dev/problems/action-conflict',
    },
    { draftVersion: 2, revisionId },
    { observedGeneration: 0, outcome: 'READY', problems: [], revisionId, validationId, warnings: [] },
    { activationId: randomUUID(), generation: 1, revisionId },
  ];
  const bodies = [
    { expectedDraftVersion: 0, options: [{ ...target, options: titleOff }], target },
    { expectedGeneration: 0, revisionId: refusedRevisionId, target },
    {
      expectedGeneration: 0,
      operation: { kind: 'ACTIVATE', revisionId: refusedRevisionId, validationId: refusedValidationId },
      storefrontAppId,
    },
    {
      expectedDraftVersion: 1,
      options: [
        {
          ...target,
          options: { ...titleOff, autocompleteLimits: { content: 0 }, fullSearch: { content: false } },
        },
      ],
      target,
    },
    { expectedGeneration: 0, revisionId, target },
    { expectedGeneration: 0, operation: { kind: 'ACTIVATE', revisionId, validationId }, storefrontAppId },
  ];
  const seen = new Set<string>();
  let writes = 0;
  const activate = activateDiscoveryContentField({
    compositionRevision: input.composition.revision,
    ownerBaseUrl: (app: string) => `https://fixture.invalid/${app}-api`,
    signBuyer: (audience: string, legalEntity: boolean) =>
      Effect.succeed(Redacted.make(`Bearer ${tenantId}-${audience}-${String(legalEntity)}`)),
    storefrontAppId,
    tenantId,
  }).pipe(
    Effect.provideContext(yield* Layer.build(discoveryOwnerActionLayer)),
    Effect.provideService(FetchHttpClient.Fetch, async (resource, init) => {
      const request = new Request(resource, init);
      expect(seen.size).toBe(5);
      expect(request.method).toBe('POST');
      expect(request.url).toBe(
        `https://fixture.invalid/commerce-search-api/commerce-search/actions/${actions[writes % actions.length]}`,
      );
      expect(request.headers.get('authorization')).toBe(`Bearer ${tenantId}-commerce-search-false`);
      expect(request.headers.get('x-ontos-composition-revision')).toBe(input.composition.revision);
      expect(decode(await request.text())).toStrictEqual(bodies[writes]);
      const receipt = receipts[writes];
      writes += 1;
      return Response.json(receipt, { status: writes === 3 ? 409 : 200 });
    }),
  );
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const index = seen.size;
      expect(index).toBeLessThan(10);
      expect(writes).toBe(index < 5 ? 0 : receipts.length);
      const step = index % 5;
      const second = step >= 2;
      const detail = step === 4;
      const suggest = step === 1 || step === 3;
      const { contentId, useKey } = second ? secondPage : page;
      const searchRoute = suggest ? 'search-suggestions' : 'searches';
      const endpoint = detail ? `contents/${useKey}?language=${language}&contentId=${contentId}` : searchRoute;
      expect(url.href).toBe(`${d24BaseUrl}/storefront/v1/${endpoint}`);
      expect(request.method).toBe(detail ? 'GET' : 'POST');
      expect(request.headers['authorization']).toBe(`Bearer ${Redacted.value(second ? secondBearer : bearer)}`);
      expect(request.headers['ontos-channel']).toBe('B2C');
      expect(request.headers['ontos-customer-session']).toBeUndefined();
      expect(request.headers['cookie']).toBeUndefined();
      const id = request.headers['x-correlation-id'] ?? '';
      expect(Schema.is(Schema.String.check(Schema.isUUID(4)))(id)).toBe(true);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      if (!detail) {
        const raw = Match.value(request.body).pipe(
          Match.tag('Uint8Array', (value) => new TextDecoder().decode(value.body)),
          Match.orElse(() => ''),
        );
        expect(decode(raw)).toStrictEqual({ locale: language, query: 'průvodce' });
      }
      const disabled = second && index >= 5;
      const items = [{ contentId, language, link, name, useKey }];
      const publication = {
        ...secondPage,
        blocks: [{ blockId: 'body', spans: [{ text: name, type: 'text' }], subjects: [], type: 'paragraph' }],
        changePosition: 5,
        dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
        kind: 'PAGE',
        language,
        mediaPublicUse: 'ANSWERED',
        title: name,
      };
      const search: Schema.JsonObject = suggest
        ? {
            groups: [
              { group: 'PRODUCTS', items: [] },
              { group: 'CATEGORIES', items: [] },
              ...(disabled ? [] : [{ group: 'CONTENT', items }]),
            ],
            state: 'suggestions',
          }
        : {
            categories: { items: [], state: 'ready' },
            content: disabled ? { state: 'disabled' } : { items, state: 'ready' },
            groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
            products: { items: [], total: 0 },
            state: 'results',
          };
      const body = detail ? publication : search;
      const headers = new Headers({ 'cache-control': 'no-store', 'x-correlation-id': detail ? id : randomUUID() });
      const reply = change(index, { body, headers, status: 200 });
      return HttpClientResponse.fromWeb(
        request,
        Response.json(reply.body, { headers: reply.headers, status: reply.status }),
      );
    }),
  );
  const proof = yield* verifyDiscoveryFieldset({
    ...input,
    activate,
    bearer,
    d24BaseUrl,
    page,
    secondBearer,
    secondPage,
  }).pipe(Effect.provideService(HttpClient.HttpClient, client));
  expect(seen.size).toBe(10);
  expect(writes).toBe(receipts.length);
  return proof;
});
