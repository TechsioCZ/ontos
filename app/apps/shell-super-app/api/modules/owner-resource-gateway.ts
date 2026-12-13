import type { ActiveApplicationCompositionServiceContract } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import { recordViewRequest } from '@app/core-runtime';
import { Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { HttpClientRequest, HttpClientResponse } from 'effect/http';

import { MODULE_API_REVISION_HEADER } from '../../src/module-api/admission.ts';
import { dispatchApprovedModuleApiRequest } from '../../src/module-api/transport.ts';
import { ShellProviderUnavailableError, ShellRecordRefusedError } from './shell-resources.ts';
import type { ShellResourceGateways } from './shell-resources.ts';

const unavailable = (cause?: unknown) => new ShellProviderUnavailableError(cause === undefined ? {} : { cause });
const shellMount = '/shell-super-app-api';
const encodeJsonText = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

/**
 * Asks the owner's detail read for one record through the owner's governed BFF, at the exact release the issuer
 * admitted, as the caller: the read decides its own access and withholds the fields the caller may not read. The
 * read is the module's API `<module>.<api>`, served at `/reads/<api>`.
 */
const makeOwnerResourceGateway = (
  authority: ActiveApplicationCompositionServiceContract,
): ShellResourceGateways['resource'] => ({
  detail: Effect.fn('ShellResourceDetail.ownerRead')(function* ownerRead(input) {
    const apiPrefix = `${input.ref.moduleId}.`;
    const api = input.operationKey.slice(apiPrefix.length);
    if (
      !input.operationKey.startsWith(apiPrefix) ||
      !/^[a-z][a-z0-9-]*$/u.test(api) ||
      !input.apiBaseUrl.startsWith(`${shellMount}/module-api/${input.appId}/`)
    ) {
      return yield* unavailable();
    }
    const now = yield* DateTime.now;
    const body = yield* encodeJsonText(
      recordViewRequest(input.view, { ...input.ref, tenantId: input.tenantId }, now),
    ).pipe(Effect.mapError(unavailable));
    const request = new Request(
      `https://shell-resource.invalid${input.apiBaseUrl.slice(shellMount.length)}/reads/${api}`,
      {
        body,
        headers: {
          authorization: Redacted.value(input.authorization),
          'content-type': 'application/json',
          [MODULE_API_REVISION_HEADER]: input.compositionRevision,
          'x-correlation-id': input.correlationId,
        },
        method: 'POST',
      },
    );
    const response = yield* dispatchApprovedModuleApiRequest(request, authority).pipe(Effect.mapError(unavailable));
    if (response.status === 403 || response.status === 404) {
      return yield* new ShellRecordRefusedError({ outcome: response.status === 403 ? 'forbidden' : 'not_found' });
    }
    if (!response.ok) {
      return yield* unavailable();
    }
    const ownerResponse = HttpClientResponse.fromWeb(HttpClientRequest.post(request.url), response);
    return yield* HttpClientResponse.schemaBodyJson(Schema.Json)(ownerResponse).pipe(
      Effect.mapError(unavailable),
      Effect.timeoutOrElse({ duration: '30 seconds', orElse: () => Effect.fail(unavailable()) }),
    );
  }),
  timeline: () => Effect.fail(unavailable()),
});

export class OwnerResourceGateway extends Context.Service<OwnerResourceGateway, ShellResourceGateways['resource']>()(
  '@app/shell-super-app/api/modules/owner-resource-gateway/OwnerResourceGateway',
) {}

export const OwnerResourceGatewayLive = Layer.effect(
  OwnerResourceGateway,
  ActiveApplicationCompositionService.pipe(Effect.map(makeOwnerResourceGateway)),
);
