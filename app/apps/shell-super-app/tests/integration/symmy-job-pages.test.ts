import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import { SYMMY_REST_PREFIX, SYMMY_ROUTES } from '@app/shared-contracts/symmy';
import { SymmyJobStatusRequestSchema } from '@app/symmy-integration/api/symmy-job-status';
import type { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { HttpApi } from '@modern-js/bff-effect/effect-client';
import { dispatchEffectBffRequest } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';

import { SymmyIngressAuthenticationLive, SymmyIngressDefectLive } from '../../api/index.ts';
import { makeSymmyGovernedDispatch } from '../../api/symmy/governed-dispatch.ts';
import {
  SymmyHostMountLive,
  SymmyIngress,
  SymmyIngressHandlersLive,
  SymmyIngressSchemaErrorLive,
  SymmyIngressTransportLive,
} from '../../api/symmy/transport.ts';
import { ShellAuthenticationApi } from '../../shared/api.ts';

const host = 'https://shell.example.test';
const revision = 'fixture-approved-revision';
const jobId = '10000000-0000-4000-8000-000000000001';
const apiBaseUrl = moduleReleaseApiBaseUrl('symmy-integration', 'fixture-build');
const itemOf = (index: number, status: 'accepted_change' | 'denied') => ({
  effects: [{ effectId: `20000000-0000-4000-8000-00000000000${index}`, owner: 'commerce.catalog', status }] as const,
  itemId: `30000000-0000-4000-8000-00000000000${index}`,
});
const accepted = (index: number) => ({ ...itemOf(index, 'accepted_change'), outcome: 'accepted' });
const denied = (index: number) => ({ ...itemOf(index, 'denied'), outcome: 'not_accepted' });
type OwnerAnswer = typeof SymmyJobStatusResponseSchema.Encoded;
/** What the owner answers for each cursor. Each page alone would read as another status than the request has. */
const ownerPages = new Map<string | undefined, OwnerAnswer>([
  [undefined, { items: [itemOf(1, 'accepted_change')], jobId, nextCursor: 'page-2', phase: 'completed_partial' }],
  ['page-2', { items: [itemOf(2, 'denied')], jobId, nextCursor: 'page-3', phase: 'completed_partial' }],
  ['page-3', { items: [itemOf(3, 'accepted_change')], jobId, phase: 'completed_partial' }],
  ['page-blocked', { items: [itemOf(4, 'denied')], jobId, nextCursor: 'page-5', phase: 'blocked' }],
]);
const refusedCursor = {
  _tag: 'SymmyJobStatusInvalidProblem',
  detail: 'owner-only diagnostic',
  status: 400,
  title: 'Private owner read',
  type: 'https://ontos.dev/problems/test-owner-read',
};

const startShell = () => {
  const asked: (typeof SymmyJobStatusRequestSchema.Type)[] = [];
  const ownerFetch: typeof fetch = async (input, init) => {
    const payload = Schema.decodeUnknownSync(SymmyJobStatusRequestSchema, { onExcessProperty: 'error' })(
      await new Request(input, init).json(),
    );
    asked.push(payload);
    const answer = ownerPages.get(payload.cursor);
    return answer === undefined
      ? Response.json(refusedCursor, { headers: { 'content-type': 'application/problem+json' }, status: 400 })
      : Response.json(answer);
  };
  const ingress = Layer.succeed(SymmyIngress, {
    admit: () => Effect.succeed({ apiBaseUrl, assertion: Redacted.make('assertion'), compositionRevision: revision }),
    dispatch: makeSymmyGovernedDispatch(Effect.succeed('request-1')),
  });
  const api = HttpApi.make(ShellAuthenticationApi.identifier).add(ShellAuthenticationApi.groups.symmy);
  const runtime = assembleEffectBffRuntime({
    api,
    handlers: SymmyIngressHandlersLive.pipe(
      Layer.provide(
        Layer.mergeAll(
          SymmyIngressAuthenticationLive.pipe(Layer.provideMerge(ingress)),
          SymmyIngressSchemaErrorLive,
          SymmyIngressDefectLive,
          Layer.succeed(FetchHttpClient.Fetch, ownerFetch),
          SecureRandom.layerWebCrypto,
        ),
      ),
    ),
    transport: SymmyIngressTransportLive.pipe(Layer.provide(SymmyHostMountLive)),
  }).createHandler({ openapi: { path: '/openapi.json' } });
  return {
    asked,
    dispose: runtime.dispose,
    read: (query: string) =>
      Effect.promise(async () => {
        const response = await dispatchEffectBffRequest(
          (request) => runtime.handler(request),
          new Request(`${host}${SYMMY_ROUTES.job.path.replace('{id}', jobId)}${query}`, {
            headers: { 'x-api-key': 'caller-api-key' },
          }),
          { prefix: SYMMY_REST_PREFIX },
        );
        const body: unknown = await response.json();
        return { body, status: response.status };
      }),
  };
};
const shell = Effect.acquireRelease(Effect.sync(startShell), ({ dispose }) => Effect.promise(dispose));

it.effect('reads a finished job page by page, each under the status of the whole request', () =>
  Effect.gen(function* readsPages() {
    const { asked, read } = yield* shell;
    const status = 'completed_partial';
    expect(yield* read('')).toEqual({
      body: { items: [accepted(1)], jobId, nextCursor: 'page-2', status },
      status: 200,
    });
    expect(yield* read('?cursor=page-2')).toEqual({
      body: { items: [denied(2)], jobId, nextCursor: 'page-3', status },
      status: 200,
    });
    expect(yield* read('?cursor=page-3')).toEqual({ body: { items: [accepted(3)], jobId, status }, status: 200 });
    expect(yield* read('?cursor=page-blocked')).toEqual({
      body: { items: [denied(4)], jobId, nextCursor: 'page-5', status: 'blocked' },
      status: 200,
    });
    expect(asked).toEqual([
      { jobId },
      { cursor: 'page-2', jobId },
      { cursor: 'page-3', jobId },
      { cursor: 'page-blocked', jobId },
    ]);
  }).pipe(Effect.scoped),
);

it.effect('answers 400 for a cursor the owner refuses, and asks no owner for one that is no cursor', () =>
  Effect.gen(function* refusesCursors() {
    const { asked, read } = yield* shell;
    const invalid = { type: 'https://ontos.dev/problems/symmy-invalid' };
    const refused = yield* read('?cursor=another-job');
    expect(refused).toMatchObject({ body: invalid, status: 400 });
    expect(refused.body).not.toMatchObject({ detail: refusedCursor.detail });
    expect(asked).toHaveLength(1);
    for (const query of ['?cursor=', '?cursor=a%20b', `?cursor=${'a'.repeat(401)}`]) {
      expect(yield* read(query), query).toMatchObject({ body: invalid, status: 400 });
    }
    expect(asked).toHaveLength(1);
  }).pipe(Effect.scoped),
);
