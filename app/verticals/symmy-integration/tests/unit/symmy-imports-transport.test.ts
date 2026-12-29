import { inProcessFetch, serveApi } from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder, HttpServerRequest } from '@modern-js/bff-effect/effect-edge';
import { Layer, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { SymmyImportsApi } from '../../shared/apis/symmy-imports.ts';
import { executeSymmyImportsWithAuthorization } from '../../src/api/symmy-imports-client.ts';

const read = (correlation: string) =>
  executeSymmyImportsWithAuthorization(
    { page: 1, route: 'customersBatch', state: 'unfinished' },
    'Bearer test',
    correlation,
    { baseUrl: 'https://owner.test' },
  );

it.live('reopening or refreshing an import filter always reads the worker state, not the Shell page cache', () =>
  Effect.gen(function* refreshImports() {
    const policy: (string | null)[] = [];
    const owner = serveApi(
      SymmyImportsApi,
      HttpApiBuilder.group(SymmyImportsApi, 'symmyImports', (group) =>
        group.handle('execute', () =>
          Effect.gen(function* readJobs() {
            const request = yield* HttpServerRequest.HttpServerRequest;
            policy.push(new Headers(request.headers).get('cache-control'));
            return { hasMore: false, jobs: [] };
          }),
        ),
      ),
    );
    yield* read('first').pipe(
      Effect.andThen(read('refresh')),
      Effect.provideContext(yield* Layer.build(inProcessFetch(owner))),
    );
    expect(policy).toEqual(['no-store', 'no-store']);
  }),
);
