import type { ActiveApplicationCompositionServiceContract } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import { coreSearchDisplayTitle } from '@app/core-runtime/search/structured/contracts';
import { Context, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { HttpClientRequest, HttpClientResponse } from 'effect/http';

import { ResourceIdSchema } from '../../shared/browser-api.ts';
import { hasSearchDestination, projectDetailDestination } from '../../shared/search-destinations.ts';
import { MODULE_API_REVISION_HEADER } from '../../src/module-api/admission.ts';
import { dispatchApprovedModuleApiRequest } from '../../src/module-api/transport.ts';
import { ShellProviderUnavailableError } from './shell-resources.ts';
import type { ShellResourceGateways } from './shell-resources.ts';

const ProjectDetailFields = Schema.Struct({
  lifecycleState: Schema.String,
  name: Schema.String,
  prefix: Schema.String,
  shortText: Schema.OptionFromNullOr(Schema.String),
});

const unavailable = (cause?: unknown) => new ShellProviderUnavailableError(cause === undefined ? {} : { cause });
const ProjectDetailRequest = Schema.fromJsonString(Schema.Struct({ projectId: ResourceIdSchema }));
const shellMount = '/shell-super-app-api';

/** Relay only the supported typed owner detail operation, at the exact release the issuer admitted. */
const makeOwnerResourceGateway = (
  authority: ActiveApplicationCompositionServiceContract,
): ShellResourceGateways['resource'] => ({
  detail: Effect.fn('ShellResourceDetail.ownerRead')(function* ownerRead(input) {
    if (
      !hasSearchDestination(input.ref) ||
      input.operationKey !== projectDetailDestination.apiKey ||
      input.appId !== projectDetailDestination.appId ||
      !input.apiBaseUrl.startsWith(`${shellMount}/module-api/projects/`)
    ) {
      return yield* unavailable();
    }
    const body = yield* Schema.encodeEffect(ProjectDetailRequest)({ projectId: input.ref.resourceId }).pipe(
      Effect.mapError(unavailable),
    );
    const request = new Request(
      `https://shell-resource.invalid${input.apiBaseUrl.slice(shellMount.length)}/reads/read-project`,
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
    if (!response.ok) {
      return yield* unavailable();
    }
    const ownerResponse = HttpClientResponse.fromWeb(HttpClientRequest.post(request.url), response);
    const project = yield* HttpClientResponse.schemaBodyJson(ProjectDetailFields)(ownerResponse).pipe(
      Effect.mapError(unavailable),
      Effect.timeoutOrElse({ duration: '30 seconds', orElse: () => Effect.fail(unavailable()) }),
    );
    return {
      fields: [
        { label: 'Prefix', value: project.prefix },
        { label: 'Lifecycle', value: project.lifecycleState },
        ...Option.match(project.shortText, { onNone: () => [], onSome: (value) => [{ label: 'Description', value }] }),
      ],
      title: coreSearchDisplayTitle(project.name),
    };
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
