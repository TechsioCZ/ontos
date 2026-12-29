import { Effect, Option, Predicate, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  OntosSearchResponseSchema,
  OntosSearchResultSchema,
  OntosSearchSuggestionsResponseSchema,
} from '../../apps/shell-super-app/shared/browser-api.ts';
import type { ProofAccountKey } from './config.mts';
import type { JsonBody } from './http.mts';
import { ProofRecorder, proofRecorder } from './report.mts';
import {
  existingHit,
  judgeStaffAnswer,
  signInAccount,
  staffQuestion,
  staffSearchRequest,
  visibilityChecks,
} from './staff.mts';
import type { StaffBrowser } from './staff.mts';

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const otherTenantId = '2324e814-2274-41bc-92bf-10803cb30c8a';
const PARTY_REGISTRY_MODULE = 'party.registry';
const PROJECTS_CORE_MODULE = 'projects.core';
const target = { moduleId: PARTY_REGISTRY_MODULE, resourceId: 'party-1', resourceType: 'party.registry.party' };
const ref = { ...target, tenantId };
const denied = 'not-visible';
const hit = Schema.decodeUnknownSync(OntosSearchResultSchema)({ kind: 'resource', ref });
const full = Schema.decodeUnknownSync(OntosSearchResponseSchema)({ partial: false, reports: [], results: [hit] });
const suggestions = Schema.decodeUnknownSync(OntosSearchSuggestionsResponseSchema)({ suggestions: [hit] });
const answer = (body: JsonBody, status = 200) => ({ body: JSON.stringify(body), elapsedMs: 1, status });
const revision = 'a'.repeat(64);
const session = (key: ProofAccountKey, client: HttpClient.HttpClient): StaffBrowser => ({
  account: {
    email: `${key}@example.invalid`,
    expectedState: key === 'norole' ? 'access_blocked' : 'authenticated',
    password: Redacted.make('unused'),
    principalId: key,
    tenantId: key === 'otherTenant' ? otherTenantId : tenantId,
  },
  browser: { client, origin: 'https://shell.invalid' },
  compositionRevision: key === 'norole' ? Option.none() : Option.some(revision),
  legalEntityId: Option.none(),
});

it.effect('posts full and prefix queries to distinct Shell reads with the available composition', () =>
  Effect.gen(function* requests() {
    const calls: unknown[] = [];
    const client = HttpClient.make((request, url) => {
      const body = Predicate.isTagged(request.body, 'Uint8Array')
        ? Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))(
            new TextDecoder().decode(request.body.body),
          )
        : null;
      calls.push({ body, method: request.method, path: url.pathname });
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, Response.json(calls.length === 1 ? full : suggestions)),
      );
    });
    const ownerRevision = 'b'.repeat(64);
    const staff = session('sales', client);
    yield* staffSearchRequest(staff, ownerRevision, 'party', 'full');
    yield* staffSearchRequest({ ...staff, compositionRevision: Option.none() }, ownerRevision, 'part', 'suggestions');
    expect(calls).toEqual([
      {
        body: { compositionRevision: revision, query: 'party' },
        method: 'POST',
        path: '/shell-super-app-api/shell/search',
      },
      {
        body: { compositionRevision: ownerRevision, purpose: 'suggestions', query: 'part' },
        method: 'POST',
        path: '/shell-super-app-api/shell/search-suggestions',
      },
    ]);
  }),
);

const refusals = [
  {
    _tag: 'ShellAuthenticationRequiredProblem',
    detail: 'A valid Shell session is required.',
    status: 401,
    title: 'Shell authentication required',
    type: 'https://ontos.dev/problems/shell-authentication-required',
  },
  {
    _tag: 'ShellTargetForbiddenProblem',
    detail: 'The requested module is forbidden in the selected context.',
    status: 403,
    title: 'Module target forbidden',
    type: 'https://ontos.dev/problems/module-target-forbidden',
  },
  {
    _tag: 'ShellSelectionRequiredProblem',
    detail: 'Select one legal entity before opening a module.',
    status: 409,
    title: 'Legal-entity selection required',
    type: 'https://ontos.dev/problems/legal-entity-selection-required',
  },
];

const modes: readonly ('full' | 'suggestions')[] = ['full', 'suggestions'];
for (const mode of modes) {
  it.effect(`${mode} identifies a title-hidden hit by type, id and tenant`, () =>
    Effect.sync(() => {
      const page = (rows: readonly JsonBody[]) =>
        mode === 'full' ? { ...full, results: rows } : { suggestions: rows };
      const visible = (body: JsonBody) =>
        judgeStaffAnswer(mode, answer(body), target, 'visible', false, tenantId).passes;
      expect(visible(page([hit]))).toBe(true);
      expect(visible(page([]))).toBe(false);
      expect(visible(page([{ kind: 'resource', ref: target }]))).toBe(false);
      for (const wrong of [
        { moduleId: PROJECTS_CORE_MODULE },
        { resourceId: 'party-2' },
        { resourceType: 'party.registry.party-contact-point' },
        { tenantId: otherTenantId },
      ]) {
        expect(visible(page([{ ...hit, ref: { ...ref, ...wrong } }]))).toBe(false);
      }
      expect(judgeStaffAnswer(mode, answer(page([hit])), target, denied, false, tenantId).passes).toBe(false);
      expect(judgeStaffAnswer(mode, answer(page([])), target, denied, true, tenantId).passes).toBe(true);
    }),
  );

  it.effect(`${mode} rejects swapped or mixed answers and refusals carrying hits`, () =>
    Effect.sync(() => {
      const swappedEmpty = mode === 'full' ? { suggestions: [] } : { ...full, results: [] };
      expect(judgeStaffAnswer(mode, answer(swappedEmpty), target, denied, false, tenantId).passes).toBe(false);
      const swapped = mode === 'full' ? suggestions : full;
      for (const body of [swapped, { ...full, ...suggestions }]) {
        expect(judgeStaffAnswer(mode, answer(body), target, 'visible', false, tenantId).passes).toBe(false);
      }
      for (const problem of refusals) {
        const refusal = answer(problem, problem.status);
        expect(judgeStaffAnswer(mode, refusal, target, denied, true, tenantId).passes).toBe(true);
        expect(judgeStaffAnswer(mode, refusal, target, 'absent', false, tenantId).passes).toBe(false);
        for (const addition of [{ results: [hit] }, suggestions, { total: 1 }]) {
          const leak = answer({ ...problem, ...addition }, problem.status);
          expect(judgeStaffAnswer(mode, leak, target, denied, true, tenantId).passes).toBe(false);
        }
      }
    }),
  );
}

it.effect('separates a denied account’s empty page from an owner’s successful absence check', () =>
  Effect.sync(() => {
    const page = { ...full, results: [] };
    const unavailable = { ...page, partial: true, reports: [{ moduleId: target.moduleId, state: 'not-ready' }] };
    const hiddenCount = answer({ ...page, total: 1 });
    expect(judgeStaffAnswer('full', hiddenCount, target, denied, true, tenantId).passes).toBe(false);
    expect(judgeStaffAnswer('full', answer(unavailable), target, 'absent', false, tenantId).passes).toBe(false);
    expect(judgeStaffAnswer('full', answer(page), target, 'absent', false, tenantId).passes).toBe(true);
  }),
);

const project = { moduleId: PROJECTS_CORE_MODULE, resourceId: 'project-1', resourceType: 'projects.project' };
const projectHit = { kind: 'resource', ref: { ...project, tenantId } };
const searches = (
  key: ProofAccountKey,
  results: readonly JsonBody[],
  prefix: readonly JsonBody[],
  total = results.length,
) =>
  session(
    key,
    HttpClient.make((request, url) => {
      const body = url.pathname.endsWith('/search-suggestions')
        ? { suggestions: prefix }
        : { partial: false, reports: [], results, total };
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
    }),
  );
const projectAccess = (allowed: boolean) => new Map([['projects.core.project.list', allowed]]);

it.effect('requires a positive owner baseline on both routes before proving Project disappearance', () =>
  Effect.gen(function* baseline() {
    const found = [projectHit];
    for (const [allowed, results, prefix, witnessed] of [
      [true, found, found, true],
      [true, [], found, false],
      [true, found, [], false],
      [false, [], [], false],
    ] as const) {
      expect(
        yield* visibilityChecks({
          ...project,
          label: 'Project',
          oracle: new Map([['owner', projectAccess(allowed)]]),
          ownerRevision: revision,
          query: 'orchid',
          seeded: true,
          signedIn: { owner: searches('owner', results, prefix) },
        }),
      ).toBe(witnessed);
    }
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

for (const seeded of [true, false]) {
  it.effect(
    `applies count and suggestion isolation by account for ${seeded ? 'seeded markers' : 'ordinary words'}`,
    () =>
      Effect.gen(function* isolation() {
        const unrelated = { ...hit, ref: { ...ref, tenantId: otherTenantId } };
        yield* visibilityChecks({
          ...project,
          label: 'Project',
          oracle: new Map([['sales', projectAccess(false)]]),
          ownerRevision: revision,
          query: 'orchid',
          seeded,
          signedIn: {
            norole: searches('norole', [], [hit], 1),
            otherTenant: searches('otherTenant', [], [unrelated], 1),
            sales: searches('sales', [hit], [hit]),
          },
        });
        const recorder = yield* ProofRecorder;
        const checks = yield* recorder.checks;
        for (const [key, verdict] of [
          ['sales', 'PASS'],
          ['norole', 'FAIL'],
          ['otherTenant', seeded ? 'FAIL' : 'PASS'],
        ]) {
          expect(
            checks
              .filter(({ step }) => step.startsWith(`${key}@`))
              .map(({ fields, verdict: result }) => [fields['mode'], result]),
          ).toEqual([
            ['full', verdict],
            ['suggestions', verdict],
          ]);
        }
      }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
  );
}

const marketTenant = 'aee63a1e-df8b-41fd-97cf-f4b65d352329';
const market = {
  moduleId: 'commerce.market-catalog',
  resourceId: '44f69504-8550-49e3-9eb3-80673e208cf0',
  resourceType: 'commerce.market-catalog.market',
};
const marketHit = { kind: 'resource', ref: { ...market, tenantId: marketTenant } };

it.effect('signs out before switching company if sign-in returns a malformed or different identity', () =>
  Effect.gen(function* invalidSignIn() {
    const identity = {
      displayName: 'Owner',
      email: 'owner@example.invalid',
      principalId: 'owner',
      tenantId: marketTenant,
    };
    const account = { ...identity, expectedState: 'authenticated', password: Redacted.make('unused') } as const;
    for (const body of [{}, { identity: { ...identity, principalId: 'other' } }]) {
      const paths: string[] = [];
      const client = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        paths.push(path);
        const response = Response.json(path.endsWith('/sign-in') ? body : { signedOut: true });
        return Effect.succeed(HttpClientResponse.fromWeb(request, response));
      });
      const result = yield* signInAccount('https://shell.invalid', account, 'company').pipe(
        Effect.provideService(HttpClient.HttpClient, client),
        Effect.scoped,
      );
      expect(Option.isNone(result)).toBe(true);
      expect(paths).toEqual(['/shell-super-app-api/auth/sign-in', '/shell-super-app-api/auth/sign-out']);
    }
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('routes identical text by explicit search mode and sends purpose only for typeahead', () =>
  Effect.sync(() => {
    const compositionRevision = 'a'.repeat(64);
    const query = 'market';
    expect(staffQuestion('suggestions', compositionRevision, query)).toEqual({
      body: { compositionRevision, purpose: 'suggestions', query },
      path: '/shell/search-suggestions',
    });
    expect(staffQuestion('full', compositionRevision, query)).toEqual({
      body: { compositionRevision, query },
      path: '/shell/search',
    });
  }),
);

it.effect('rejects a discovery page as typeahead even when expecting no visible records', () =>
  Effect.sync(() => {
    const page = answer({ partial: false, reports: [], results: [] });
    expect(judgeStaffAnswer('suggestions', page, market, denied, false, marketTenant).passes).toBe(false);
    expect(judgeStaffAnswer('full', page, market, denied, false, marketTenant).passes).toBe(true);
    const empty = answer({ suggestions: [] });
    expect(judgeStaffAnswer('full', empty, market, denied, false, marketTenant).passes).toBe(false);
    expect(judgeStaffAnswer('suggestions', empty, market, denied, false, marketTenant).passes).toBe(true);
  }),
);

it.effect('detects a leaked reference without a title and rejects lookalikes and malformed suggestions', () =>
  Effect.sync(() => {
    const leaked = answer({ suggestions: [marketHit] });
    expect(judgeStaffAnswer('suggestions', leaked, market, 'visible', false, marketTenant).passes).toBe(true);
    expect(judgeStaffAnswer('suggestions', leaked, market, denied, false, marketTenant).passes).toBe(false);
    const other = { ...market, resourceType: 'commerce.market-catalog.market-definition-revision' };
    expect(judgeStaffAnswer('suggestions', leaked, other, 'visible', false, marketTenant).passes).toBe(false);
    const mixed = answer({ results: [marketHit], suggestions: [] });
    expect(judgeStaffAnswer('suggestions', mixed, market, denied, false, marketTenant).passes).toBe(false);
    expect(
      judgeStaffAnswer('suggestions', { ...leaked, status: 403 }, market, denied, false, marketTenant).passes,
    ).toBe(false);
    const malformed = answer({ suggestions: [market] });
    expect(judgeStaffAnswer('suggestions', malformed, market, denied, false, marketTenant).passes).toBe(false);
  }),
);

it.effect('rejects foreign hits alongside authorized rows and nonzero foreign-tenant marker counts', () =>
  Effect.sync(() => {
    const other = { ...marketHit, ref: { ...marketHit.ref, tenantId: '28806f8b-51b4-4d7b-b762-b98a58eea9b5' } };
    const mixed = answer({ suggestions: [marketHit, other] });
    expect(judgeStaffAnswer('suggestions', mixed, market, 'visible', false, marketTenant).passes).toBe(false);
    const total = answer({ partial: false, reports: [], results: [], total: 1 });
    expect(judgeStaffAnswer('full', total, market, denied, true, marketTenant).passes).toBe(false);
    const unexpected = answer({
      suggestions: [{ ...marketHit, ref: { ...marketHit.ref, resourceId: 'f0b04014-1c92-4193-9c86-1dd85a7b3b06' } }],
    });
    expect(judgeStaffAnswer('suggestions', unexpected, market, denied, true, marketTenant).passes).toBe(false);
  }),
);

it.effect('a supplied total must cover every returned staff row', () =>
  Effect.sync(() => {
    const page = {
      partial: false,
      reports: [],
      results: [marketHit, { ...marketHit, ref: { ...marketHit.ref, resourceId: marketTenant } }],
    };
    for (const total of [undefined, 1, 2]) {
      expect(
        judgeStaffAnswer(
          'full',
          answer(total === undefined ? page : { ...page, total }),
          market,
          'visible',
          false,
          marketTenant,
        ).passes,
      ).toBe(total !== 1);
    }
  }),
);

it.effect('a conflicting module neither proves visibility nor hides a leaked record', () =>
  Effect.sync(() => {
    const conflict = { ...marketHit, ref: { ...marketHit.ref, moduleId: PARTY_REGISTRY_MODULE } };
    for (const mode of ['full', 'suggestions'] as const) {
      const page = answer(
        mode === 'full' ? { partial: false, reports: [], results: [conflict] } : { suggestions: [conflict] },
      );
      for (const expectation of ['visible', denied] as const) {
        expect(judgeStaffAnswer(mode, page, market, expectation, false, marketTenant).passes).toBe(false);
      }
      expect(judgeStaffAnswer(mode, answer({ code: 'private' }), market, denied, false, marketTenant)).toEqual({
        fields: { problem: 'invalid response body' },
        passes: false,
      });
    }
  }),
);

it.effect('staff exact counts agree with the first page continuation', () =>
  Effect.sync(() => {
    const page = { partial: false, reports: [], results: [marketHit] };
    const passes = (fields: JsonBody) =>
      judgeStaffAnswer('full', answer({ ...page, ...fields }), market, 'visible', false, marketTenant).passes;
    expect(passes({ total: 2 })).toBe(false);
    expect(passes({ next: 'more', total: 1 })).toBe(false);
    expect(passes({ next: 'more', total: 2 })).toBe(true);
    expect(passes({ next: 'more' })).toBe(true);
  }),
);

it.effect('checks the first existing hit against its owner and tenant before using it as evidence', () =>
  Effect.sync(() => {
    const page = { partial: false, reports: [], results: [] };
    expect(existingHit(answer(page), marketTenant)).toEqual({ problem: 'no matching record' });
    expect(existingHit(answer({ ...page, next: 'more' }), marketTenant)).toEqual({ problem: 'invalid response body' });
    const foreignProject = { ...marketHit.ref, moduleId: PROJECTS_CORE_MODULE, resourceType: 'projects.project' };
    const first = (candidate: typeof foreignProject) =>
      existingHit(
        answer({
          ...page,
          results: [
            { ...marketHit, ref: candidate },
            { ...marketHit, ref: foreignProject },
          ],
        }),
        marketTenant,
      );
    expect(first(foreignProject).hit?.ref).toEqual(foreignProject);
    expect(first({ ...foreignProject, moduleId: 'projects' }).hit).toBeUndefined();
    expect(first({ ...foreignProject, tenantId: market.resourceId }).hit).toBeUndefined();
    expect(first(marketHit.ref).hit).toBeUndefined();
    expect(
      first({ ...foreignProject, moduleId: PARTY_REGISTRY_MODULE, resourceType: 'party.registry.party' }).hit,
    ).toBeDefined();
  }),
);
