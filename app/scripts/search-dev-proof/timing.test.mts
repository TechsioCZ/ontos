import { Effect, Option, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  OntosSearchResponseSchema,
  OntosSearchSuggestionsResponseSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import type { DevProofConfig, ProofAccount, ProofAccountKey } from './config.mts';
import { ProofRecorder, ProofRecorderLive } from './report.mts';
import type { ProofRecord } from './seed.mts';
import { runTimings } from './timing.mts';

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const otherTenant = { legalEntityId: 'other', tenantId: '2324e814-2274-41bc-92bf-10803cb30c8a' };
const account = (key: ProofAccountKey): ProofAccount => ({
  email: `${key}@example.invalid`,
  expectedState: 'authenticated',
  key,
  password: Redacted.make('unused'),
  principalId: key,
  tenantId: key === 'otherTenant' ? otherTenant.tenantId : tenantId,
});
const config: DevProofConfig = {
  accounts: {
    finance: account('finance'),
    norole: account('norole'),
    otherTenant: account('otherTenant'),
    owner: account('owner'),
    sales: account('sales'),
    warehouse: account('warehouse'),
  },
  demoTenant: { legalEntityId: 'unused', tenantId },
  otherTenant,
  shellOrigin: 'https://shell.invalid',
  storefrontApi: 'https://storefront.invalid',
  storefrontClient: Option.none(),
};

it.effect('keeps all 200s and counts missing or wrong products separately for each Staff read', () =>
  Effect.gen(function* timings() {
    const target: ProofRecord = {
      kind: 'product',
      marker: 'orchid',
      moduleId: 'commerce.catalog',
      resourceId: 'product-1',
      resourceType: 'commerce.catalog.product',
    };
    const { moduleId, resourceId, resourceType } = target;
    const ref = { moduleId, resourceId, resourceType, tenantId };
    const hit = { kind: 'resource', ref };
    const fullPage = Schema.decodeUnknownSync(OntosSearchResponseSchema);
    const typeahead = Schema.decodeUnknownSync(OntosSearchSuggestionsResponseSchema);
    const found = fullPage({ partial: false, reports: [], results: [hit] });
    const suggested = typeahead({ suggestions: [hit] });
    const replies = [
      found,
      fullPage({ ...found, results: [] }),
      found,
      suggested,
      typeahead({ suggestions: [{ ...hit, ref: { ...ref, resourceId: 'product-2' } }] }),
      typeahead({ suggestions: [] }),
    ];
    const calls: unknown[] = [];
    const client = HttpClient.make((request, url) => {
      const body = Predicate.isTagged(request.body, 'Uint8Array')
        ? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(
            new TextDecoder().decode(request.body.body),
          )
        : null;
      calls.push({ body, path: url.pathname });
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(replies.shift())));
    });
    const revision = 'a'.repeat(64);
    const browser = {
      account: config.accounts.owner,
      browser: { client, origin: config.shellOrigin },
      compositionRevision: Option.some(revision),
      legalEntityId: Option.none<string>(),
    };
    yield* runTimings({
      config,
      owner: Option.some({ browser, revision, target }),
      samples: 3,
      storefront: Option.none(),
    }).pipe(Effect.provideService(HttpClient.HttpClient, client));
    const full = {
      body: { compositionRevision: revision, query: 'orchid' },
      path: '/shell-super-app-api/shell/search',
    };
    const suggestions = {
      body: { compositionRevision: revision, purpose: 'suggestions', query: 'orchi' },
      path: '/shell-super-app-api/shell/search-suggestions',
    };
    expect(calls).toEqual([full, full, full, suggestions, suggestions, suggestions]);
    const recorder = yield* ProofRecorder;
    const failed = { samples: 3, statuses: { '200': 3 }, verdict: 'FAIL' };
    expect(yield* recorder.timings).toMatchObject([
      { errors: 1, kind: 'staff.full', ...failed },
      { errors: 2, kind: 'staff.suggestions', ...failed },
    ]);
  }).pipe(Effect.provide(ProofRecorderLive)),
);
