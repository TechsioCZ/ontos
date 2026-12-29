import { randomUUID } from 'node:crypto';

import { PgClient } from '@effect/sql-pg';
import { Effect, Layer, Redacted, Schema, Stream } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Statement } from 'effect/sql';

import { RequestSearchProjectionWorkActionForbiddenProblemSchema } from '../../../verticals/commerce-search/shared/apis/request-search-projection-work-action.ts';
import type { DiscoveryLossProof } from '../../integration/support/commerce-search-discovery-loss.mts';
import { discoveryOwnerActionLayer } from '../../integration/support/commerce-search-discovery-owner-facts.mts';
import { requestDiscoveryRebuild } from '../../integration/support/commerce-search-discovery-rebuild.mts';
import type { DiscoveryTenantPair } from '../../integration/support/commerce-search-discovery-tenants.mts';

type Input = Pick<Parameters<typeof requestDiscoveryRebuild>[0], 'catalog' | 'initialProjectionRevision'> & {
  readonly composition: { readonly revision: string };
  readonly lossProof: DiscoveryLossProof;
  readonly projectionRevision: string;
  readonly tenants: DiscoveryTenantPair;
};

const unexpected = () => Effect.die('Unexpected statement');
export const exerciseRebuild = (
  input: Omit<Input, 'lossProof' | 'projectionRevision'>,
  fault?:
    | 'history'
    | 'changed'
    | 'status'
    | 'code'
    | 'reason'
    | 'extra'
    | 'missing'
    | 'allowed'
    | 'receipt'
    | 'audit'
    | 'denied',
) => {
  const requestId = randomUUID();
  const requesterId = randomUUID();
  const events: string[] = [];
  const calls: { body: Schema.Json; headers: Headers; method: string; url: string }[] = [];
  const observations: (readonly unknown[])[] = [];
  const admin = Statement.make(
    Effect.succeed({
      execute: (sql, params) =>
        Effect.sync(() => {
          observations.push(params);
          if (sql.includes('as seller_history')) {
            events.push('snapshot');
            return [
              {
                denied: calls.length > 0 ? true : null,
                events: '{a}',
                messages: '{b}',
                queues: fault === 'changed' && calls.length ? '{changed}' : '{c}',
                seller_history: fault !== 'history',
                succeeded: false,
              },
            ];
          }
          events.push('audit');
          return [
            { binding: true, executed: true, invocation: true, published: true, queued: fault !== 'audit', wake: true },
          ];
        }),
      executeRaw: unexpected,
      executeStream: () => Stream.die('Unexpected stream'),
      executeUnprepared: unexpected,
      executeValues: unexpected,
      executeValuesUnprepared: unexpected,
    }),
    PgClient.makeCompiler(),
    [],
    (rows) => rows,
  );
  const transport: typeof fetch = async (target, init) => {
    const request = new Request(target, init);
    const { headers, method, url } = request;
    calls.push({
      body: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(await request.text()),
      headers,
      method,
      url,
    });
    const authorization = headers.get('authorization');
    events.push(authorization ?? 'unsigned');
    if ((authorization === 'Bearer staff' && fault !== 'allowed') || fault === 'denied') {
      const refusal = {
        _tag: 'RequestSearchProjectionWorkActionForbiddenProblem',
        code: fault === 'code' ? 'module_state_denied' : 'action_permission_denied',
        detail: 'The principal is not permitted to perform this Action.',
        status: 403,
        title: 'Action forbidden',
        type: 'https://ontos.dev/problems/action-forbidden',
      };
      const reasons = [fault === 'reason' ? 'deny.agent_forbidden' : 'deny.workload_only'];
      if (fault === 'extra') {
        reasons.push('deny.agent_forbidden');
      }
      const problem = Schema.decodeUnknownSync(RequestSearchProjectionWorkActionForbiddenProblemSchema)(
        fault === 'missing' ? refusal : { ...refusal, reasons },
      );
      return Response.json(problem, {
        headers: { 'content-type': 'application/problem+json' },
        status: fault === 'status' ? 401 : 403,
      });
    }
    return Response.json({ requestId: fault === 'receipt' ? 'invalid' : requestId });
  };
  const start = Effect.gen(function* rebuildRequest() {
    const services = yield* Layer.build(discoveryOwnerActionLayer);
    return yield* requestDiscoveryRebuild({
      admin,
      baseUrl: 'https://fixture.invalid/commerce-search-api',
      catalog: input.catalog,
      compositionRevision: input.composition.revision,
      initialProjectionRevision: input.initialProjectionRevision,
      requesterId,
      scope: input.tenants.first,
      signRequester: Effect.succeed(Redacted.make('Bearer requester')),
      signStaff: Effect.succeed(Redacted.make('Bearer staff')),
      staffPrincipalId: randomUUID(),
    }).pipe(Effect.provideContext(services), Effect.provideService(FetchHttpClient.Fetch, transport));
  });
  return { calls, events, observations, requesterId, requestId, start };
};

export const runRebuild = (input: Input) =>
  exerciseRebuild(input).start.pipe(Effect.flatMap(({ finish }) => finish(input)));
