import { recordViewRequest } from '@app/core-runtime';
import { moduleReleaseFetch } from '@app/core-runtime/unit-service-fetch';
import { DateTime, Effect, Schema } from 'effect';

import { servedClientDescription } from '../../src/module-api/client-description.ts';
import { ShellRecordRefusedError } from './shell-record-refused.ts';
import { ShellProviderUnavailableError } from './shell-resources.ts';
import type { ShellResourceProviderHandler } from './shell-resources.ts';

type ModuleReleaseTransport = typeof moduleReleaseFetch;

const encodeJsonText = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

/**
 * The owner's detail read route inside its own BFF: the module's API `<module>.<api>` is served at
 * `/<appId>-api/reads/<api>`. A key outside its owner's namespace has no route.
 */
const readPath = (appId: string, moduleId: string, readApi: string): string | undefined => {
  const prefix = `${moduleId}.`;
  const api = readApi.startsWith(prefix) ? readApi.slice(prefix.length) : '';
  return /^[a-z0-9][a-z0-9-]*$/u.test(api) ? `/${appId}-api/reads/${api}` : undefined;
};

/**
 * Server-to-server record view gateway: asks the owner's detail read for one record through the approved owner
 * release, as the caller, with its own audience-scoped assertion. The read decides its own access and withholds the
 * fields the caller may not read; its 403 and 404 are the record view's answer.
 */
export const makeOwnerRecordGateway = (
  transport: ModuleReleaseTransport,
): Pick<ShellResourceProviderHandler, 'detail'> => ({
  detail: Effect.fn('ShellRecordView.ownerRead')(
    function* ownerRead(input) {
      const path = readPath(input.appId, input.ref.moduleId, input.apiKey);
      if (path === undefined || input.module.deployment.appId !== input.appId) {
        return yield* new ShellProviderUnavailableError();
      }
      const now = yield* DateTime.now;
      const response = yield* transport(
        new Request(new URL(path, 'https://module.invalid'), {
          body: yield* encodeJsonText(recordViewRequest(input.view, { ...input.ref, tenantId: input.tenantId }, now)),
          headers: {
            ...(yield* servedClientDescription),
            accept: 'application/json',
            authorization: input.authorization,
            'content-type': 'application/json',
            'x-correlation-id': input.correlationId,
          },
          method: 'POST',
        }),
        input.module,
      );
      // The owner's refusal and its missing record are the answer; never read or retain their private bodies.
      if (response.status === 403 || response.status === 404) {
        return yield* new ShellRecordRefusedError({ outcome: response.status === 403 ? 'forbidden' : 'not_found' });
      }
      const body = yield* Effect.tryPromise(response.text.bind(response)).pipe(Effect.timeout('30 seconds'));
      if (!response.ok) {
        return yield* new ShellProviderUnavailableError({ cause: { status: response.status } });
      }
      return yield* decodeJsonText(body);
    },
    Effect.mapError((cause) =>
      Schema.is(ShellProviderUnavailableError)(cause) || Schema.is(ShellRecordRefusedError)(cause)
        ? cause
        : new ShellProviderUnavailableError({ cause }),
    ),
  ),
});

export const ownerRecordGateway = makeOwnerRecordGateway(moduleReleaseFetch);
