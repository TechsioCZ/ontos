import { ApplicationCompositionModuleSchema } from '@app/core-runtime';
import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import { PartyRegistrySearchClient } from '@app/party-registry/apis/search/client';
import { Context, Duration, Effect, Layer, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from 'effect/http';

import { ShellProviderUnavailableError } from './provider-contracts.ts';
import type { ShellSearchProviderHandler, ShellSearchProviderRequest } from './provider-contracts.ts';
import { searchProviders } from './providers.ts';
import { OntosSearchReleaseFetch } from './release-fetch.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { capturedShellCatalog } from '../modules/captured-shell-catalog.ts';
import { admitModuleApiRequest } from '../../src/module-api/admission.ts';

export class OntosSearchGateway extends Context.Service<OntosSearchGateway, ShellSearchProviderHandler>()(
  '@app/shell-super-app/api/ontos-search/transport/OntosSearchGateway',
) {}

const sameRelease = Schema.toEquivalence(ApplicationCompositionModuleSchema);
const partyRegistryModuleId = 'party.registry';
const partyRegistryAppId = 'party-registry';
const unavailable = (cause?: unknown) =>
  new ShellProviderUnavailableError(cause === undefined ? {} : { cause: Redacted.make(cause) });
/** The captured catalog is already admitted by the outer governed Read, never refreshed here. */
const validateReleaseBinding = Effect.fn('OntosSearchTransport.validateReleaseBinding')(
  function* validateReleaseBinding(input: ShellSearchProviderRequest) {
    const { catalog, release } = input;
    const approved = catalog.composition.modules.find((module) => module.moduleId === input.moduleId);
    const contract = catalog.contracts.find((candidate) => candidate.manifest.module.id === input.moduleId);
    const provider = searchProviders(catalog).find(
      (candidate) =>
        candidate.appId === input.appId &&
        candidate.moduleId === input.moduleId &&
        candidate.contribution.contributionKey === input.contributionKey &&
        candidate.contribution.searchKey === input.searchKey &&
        candidate.descriptor.resourceType === input.resourceType,
    );
    if (
      input.compositionRevision !== catalog.composition.revision ||
      approved === undefined ||
      contract === undefined ||
      !sameRelease(approved, release) ||
      contract.deployment.appId !== release.deployment.appId ||
      contract.deployment.buildMarker !== release.deployment.buildMarker ||
      release.deployment.appId !== input.appId ||
      provider === undefined ||
      provider.descriptor.owningModuleId !== input.moduleId ||
      provider.contribution.entrypoint.moduleKey !== input.moduleId ||
      provider.descriptor.accessKey !== provider.contribution.accessDeclaration?.key ||
      (input.includeArchived !== undefined &&
        provider.descriptor.requestFilters?.includes('includeArchived') !== true) ||
      (input.role !== undefined && provider.descriptor.requestFilters?.includes('role') !== true) ||
      !release.allowedContributions.includes(provider.contribution.contributionKey)
    ) {
      return yield* unavailable();
    }
    return yield* Effect.void;
  },
);

/** Populate Effect's native body cache; generated decoding reuses the same bytes and response. */
const readOwnerResponse = Effect.fn('OntosSearchTransport.readOwnerResponse')(function* readOwnerResponse(
  request: HttpClientRequest.HttpClientRequest,
  response: Response,
) {
  if (
    response.status !== 200 ||
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json' ||
    response.body === null
  ) {
    return yield* unavailable();
  }
  const nativeResponse = HttpClientResponse.fromWeb(request, response);
  yield* nativeResponse.arrayBuffer.pipe(Effect.mapError(unavailable));
  return nativeResponse;
});

export const OntosSearchNativeHttpClientLive = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* makeOntosSearchNativeHttpClient() {
    const transport = yield* OntosSearchReleaseFetch;
    const prepareRequest = Effect.fn('OntosSearchTransport.prepareRequest')(function* prepareRequest(
      request: HttpClientRequest.HttpClientRequest,
    ) {
      const catalog = yield* capturedShellCatalog.pipe(Effect.mapError(unavailable));
      const release = catalog.composition.modules.find((module) => module.moduleId === partyRegistryModuleId);
      if (
        release === undefined ||
        release.deployment.appId !== partyRegistryAppId ||
        request.headers['x-ontos-composition-revision'] !== catalog.composition.revision ||
        request.headers['authorization'] === undefined ||
        request.headers['x-correlation-id'] === undefined
      ) {
        return yield* unavailable();
      }
      return request.pipe(
        HttpClientRequest.prependUrl(
          `https://module.invalid${moduleReleaseApiBaseUrl(release.deployment.appId, release.deployment.buildMarker)}`,
        ),
      );
    });
    const dispatch = Effect.fn('OntosSearchTransport.dispatch')(function* dispatch(
      request: HttpClientRequest.HttpClientRequest,
      signal: AbortSignal,
    ) {
      const catalog = yield* capturedShellCatalog.pipe(Effect.mapError(unavailable));
      const webRequest = yield* HttpClientRequest.toWeb(request, { signal });
      const url = new URL(webRequest.url);
      const prefix = shellAuthenticationApiContract.apiPrefix;
      if (!url.pathname.startsWith(`${prefix}/module-api/`)) {
        return yield* unavailable();
      }
      url.pathname = url.pathname.slice(prefix.length);
      const target = yield* admitModuleApiRequest(new Request(url, webRequest), catalog.composition);
      if (target.module.moduleId !== partyRegistryModuleId || target.module.deployment.appId !== partyRegistryAppId) {
        return yield* unavailable();
      }
      const response = yield* transport.fetch(target.forwardedRequest, target.module);
      return yield* readOwnerResponse(request, response);
    });
    return HttpClient.make((request, _url, signal) =>
      dispatch(request, signal).pipe(
        Effect.mapError(
          (cause) =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ cause: Redacted.make(cause), request }),
            }),
        ),
      ),
    ).pipe(
      HttpClient.mapRequestEffect((request) =>
        prepareRequest(request).pipe(
          Effect.mapError(
            (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ cause: Redacted.make(cause), request }),
              }),
          ),
        ),
      ),
    );
  }),
);

export const OntosSearchGatewayLive = Layer.effect(
  OntosSearchGateway,
  Effect.gen(function* makeOntosSearchGateway() {
    const client = yield* PartyRegistrySearchClient;
    return {
      search: Effect.fn('OntosSearchTransport.search')(function* search(input: ShellSearchProviderRequest) {
        yield* validateReleaseBinding(input);
        if (input.appId !== partyRegistryAppId || input.moduleId !== partyRegistryModuleId) {
          return yield* unavailable();
        }
        const payload =
          input.includeArchived === undefined
            ? { query: input.query }
            : { includeArchived: input.includeArchived, query: input.query };
        if (
          input.searchKey === 'party.registry.parties' &&
          input.contributionKey === 'party.registry.search.parties' &&
          input.resourceType === 'party.registry.party'
        ) {
          if (input.role !== undefined) {
            return yield* unavailable();
          }
          return yield* client
            .parties(
              { payload },
              {
                authorization: input.authorization,
                'x-correlation-id': input.correlationId,
                'x-ontos-composition-revision': input.compositionRevision,
              },
            )
            .pipe(
              Effect.mapError(unavailable),
              Effect.scoped,
              Effect.timeoutOrElse({ duration: Duration.seconds(30), orElse: () => Effect.fail(unavailable()) }),
            );
        }
        if (
          input.searchKey === 'party.registry.counterparties' &&
          input.contributionKey === 'party.registry.search.counterparties' &&
          input.resourceType === 'party.registry.counterparty'
        ) {
          const filtered = input.role === undefined ? payload : { ...payload, role: input.role };
          return yield* client
            .counterparties(
              { payload: filtered },
              {
                authorization: input.authorization,
                'x-correlation-id': input.correlationId,
                'x-ontos-composition-revision': input.compositionRevision,
              },
            )
            .pipe(
              Effect.mapError(unavailable),
              Effect.scoped,
              Effect.timeoutOrElse({ duration: Duration.seconds(30), orElse: () => Effect.fail(unavailable()) }),
            );
        }
        return yield* unavailable();
      }),
    };
  }),
);
