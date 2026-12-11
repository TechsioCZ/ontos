import type { ActiveApplicationCompositionServiceContract } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import {
  coreSearchStaffVisibilityKey,
  CoreSearchStaffVisibilityRequestSchema,
  CoreSearchStaffVisibilityResponseSchema,
} from '@app/core-runtime/search/foundation/staff-visibility';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { HttpClientRequest, HttpClientResponse } from 'effect/http';

import { MODULE_API_REVISION_HEADER } from '../../src/module-api/admission.ts';
import { dispatchApprovedModuleApiRequest } from '../../src/module-api/transport.ts';
import { OntosSearchOwnerGateway } from '../ontos-search/owner-gateway.ts';
import type { OntosSearchOwnerGatewayService } from '../ontos-search/owner-gateway.ts';
import { ShellProviderUnavailableError } from './shell-resources.ts';

/*
 * The relay of OntOS Search to an owner's batched staff visibility read: one POST of the page's
 * candidate records to the owner's read, as the searching caller (the assertion the Shell issued for
 * that caller at the admitted release), dispatched in-process through the approved module API
 * transport. The answer is decoded strictly and narrowed to the asked records; any refusal, timeout or
 * malformed answer is unavailable, so no candidate is released without the owner's admission.
 */

const unavailable = (cause?: unknown) => new ShellProviderUnavailableError(cause === undefined ? {} : { cause });
const shellMount = '/shell-super-app-api';
const encodeRequest = Schema.encodeUnknownEffect(Schema.fromJsonString(CoreSearchStaffVisibilityRequestSchema));

const makeOwnerVisibilityGateway = (
  authority: ActiveApplicationCompositionServiceContract,
): OntosSearchOwnerGatewayService => ({
  visible: Effect.fn('OntosSearchOwnerVisibility.relay')(function* relay(input) {
    if (!input.apiBaseUrl.startsWith(`${shellMount}/module-api/`)) {
      return yield* unavailable();
    }
    const body = yield* encodeRequest({ refs: input.refs }).pipe(Effect.mapError(unavailable));
    const request = new Request(
      `https://shell-search-visibility.invalid${input.apiBaseUrl.slice(shellMount.length)}${input.path}`,
      {
        body,
        headers: {
          authorization: Redacted.value(input.authorization),
          'content-type': 'application/json',
          [MODULE_API_REVISION_HEADER]: input.compositionRevision,
          'x-correlation-id': input.scope.correlationId,
        },
        method: 'POST',
      },
    );
    const response = yield* dispatchApprovedModuleApiRequest(request, authority).pipe(Effect.mapError(unavailable));
    if (!response.ok) {
      return yield* unavailable({ status: response.status });
    }
    const ownerResponse = HttpClientResponse.fromWeb(HttpClientRequest.post(request.url), response);
    const { visible } = yield* HttpClientResponse.schemaBodyJson(CoreSearchStaffVisibilityResponseSchema)(
      ownerResponse,
    ).pipe(
      Effect.mapError(unavailable),
      Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.fail(unavailable()) }),
    );
    const asked = new Set(input.refs.map(coreSearchStaffVisibilityKey));
    return new Set(
      visible.flatMap((ref) => {
        const key = coreSearchStaffVisibilityKey(ref);
        return asked.has(key) ? [key] : [];
      }),
    );
  }),
});

export const OntosSearchOwnerGatewayLive = Layer.effect(
  OntosSearchOwnerGateway,
  ActiveApplicationCompositionService.pipe(Effect.map(makeOwnerVisibilityGateway)),
);
