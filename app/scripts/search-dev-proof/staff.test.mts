import { Effect, Option, Redacted } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import type { JsonBody } from './http.mts';
import { ProofRecorderLive } from './report.mts';
import { existingHit, judgeStaffAnswer, signInAccount, staffQuestion } from './staff.mts';

const absent = 'not-visible';
const tenant = 'aee63a1e-df8b-41fd-97cf-f4b65d352329';
const target = {
  moduleId: 'commerce.market-catalog',
  resourceId: '44f69504-8550-49e3-9eb3-80673e208cf0',
  resourceType: 'commerce.market-catalog.market',
};
const hit = { kind: 'resource', ref: { ...target, tenantId: tenant } };
const answer = (body: JsonBody) => ({ body: JSON.stringify(body), elapsedMs: 1, status: 200 });

it.effect('signs out before switching company if sign-in returns a malformed or different identity', () =>
  Effect.gen(function* invalidSignIn() {
    const identity = { displayName: 'Owner', email: 'owner@example.invalid', principalId: 'owner', tenantId: tenant };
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
  }).pipe(Effect.provide(ProofRecorderLive)),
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
    expect(judgeStaffAnswer('suggestions', page, target, absent, false, tenant).passes).toBe(false);
    expect(judgeStaffAnswer('full', page, target, absent, false, tenant).passes).toBe(true);
    const empty = answer({ suggestions: [] });
    expect(judgeStaffAnswer('full', empty, target, absent, false, tenant).passes).toBe(false);
    expect(judgeStaffAnswer('suggestions', empty, target, absent, false, tenant).passes).toBe(true);
  }),
);

it.effect('detects a leaked reference without a title and rejects lookalikes and malformed suggestions', () =>
  Effect.sync(() => {
    const suggestions = answer({ suggestions: [hit] });
    expect(judgeStaffAnswer('suggestions', suggestions, target, 'visible', false, tenant).passes).toBe(true);
    expect(judgeStaffAnswer('suggestions', suggestions, target, absent, false, tenant).passes).toBe(false);
    const other = { ...target, resourceType: 'commerce.market-catalog.market-definition-revision' };
    expect(judgeStaffAnswer('suggestions', suggestions, other, 'visible', false, tenant).passes).toBe(false);
    const mixed = answer({ results: [hit], suggestions: [] });
    expect(judgeStaffAnswer('suggestions', mixed, target, absent, false, tenant).passes).toBe(false);
    expect(judgeStaffAnswer('suggestions', { ...suggestions, status: 403 }, target, absent, false, tenant).passes).toBe(
      false,
    );
    const malformed = answer({ suggestions: [target] });
    expect(judgeStaffAnswer('suggestions', malformed, target, absent, false, tenant).passes).toBe(false);
  }),
);

it.effect('rejects foreign hits alongside authorized rows and nonzero foreign-tenant marker counts', () =>
  Effect.sync(() => {
    const other = { ...hit, ref: { ...hit.ref, tenantId: '28806f8b-51b4-4d7b-b762-b98a58eea9b5' } };
    const mixed = answer({ suggestions: [hit, other] });
    expect(judgeStaffAnswer('suggestions', mixed, target, 'visible', false, tenant).passes).toBe(false);
    const total = answer({ partial: false, reports: [], results: [], total: 1 });
    expect(judgeStaffAnswer('full', total, target, absent, true, tenant).passes).toBe(false);
    const unexpected = answer({
      suggestions: [{ ...hit, ref: { ...hit.ref, resourceId: 'f0b04014-1c92-4193-9c86-1dd85a7b3b06' } }],
    });
    expect(judgeStaffAnswer('suggestions', unexpected, target, absent, true, tenant).passes).toBe(false);
  }),
);

it.effect('a supplied total must cover every returned staff row', () =>
  Effect.sync(() => {
    const page = { partial: false, reports: [], results: [hit, { ...hit, ref: { ...hit.ref, resourceId: tenant } }] };
    for (const total of [undefined, 1, 2]) {
      expect(
        judgeStaffAnswer(
          'full',
          answer(total === undefined ? page : { ...page, total }),
          target,
          'visible',
          false,
          tenant,
        ).passes,
      ).toBe(total !== 1);
    }
  }),
);

it.effect('a conflicting module neither proves visibility nor hides a leaked record', () =>
  Effect.sync(() => {
    const conflict = { ...hit, ref: { ...hit.ref, moduleId: 'party.registry' } };
    for (const mode of ['full', 'suggestions'] as const) {
      const page = answer(
        mode === 'full' ? { partial: false, reports: [], results: [conflict] } : { suggestions: [conflict] },
      );
      for (const expectation of ['visible', absent] as const) {
        expect(judgeStaffAnswer(mode, page, target, expectation, false, tenant).passes).toBe(false);
      }
      expect(judgeStaffAnswer(mode, answer({ code: 'private' }), target, absent, false, tenant)).toEqual({
        fields: { problem: 'invalid response body' },
        passes: false,
      });
    }
  }),
);

it.effect('staff exact counts agree with the first page continuation', () =>
  Effect.sync(() => {
    const page = { partial: false, reports: [], results: [hit] };
    const passes = (fields: JsonBody) =>
      judgeStaffAnswer('full', answer({ ...page, ...fields }), target, 'visible', false, tenant).passes;
    expect(passes({ total: 2 })).toBe(false);
    expect(passes({ next: 'more', total: 1 })).toBe(false);
    expect(passes({ next: 'more', total: 2 })).toBe(true);
    expect(passes({ next: 'more' })).toBe(true);
  }),
);

it.effect('checks the first existing hit against its owner and tenant before using it as evidence', () =>
  Effect.sync(() => {
    const page = { partial: false, reports: [], results: [] };
    expect(existingHit(answer(page), tenant)).toEqual({ problem: 'no matching record' });
    expect(existingHit(answer({ ...page, next: 'more' }), tenant)).toEqual({ problem: 'invalid response body' });
    const project = { ...hit.ref, moduleId: 'projects.core', resourceType: 'projects.project' };
    const first = (ref: typeof project) =>
      existingHit(
        answer({
          ...page,
          results: [
            { ...hit, ref },
            { ...hit, ref: project },
          ],
        }),
        tenant,
      );
    expect(first(project).hit?.ref).toEqual(project);
    expect(first({ ...project, moduleId: 'projects' }).hit).toBeUndefined();
    expect(first({ ...project, tenantId: target.resourceId }).hit).toBeUndefined();
    expect(first(hit.ref).hit).toBeUndefined();
    expect(first({ ...project, moduleId: 'party.registry', resourceType: 'party.registry.party' }).hit).toBeDefined();
  }),
);
