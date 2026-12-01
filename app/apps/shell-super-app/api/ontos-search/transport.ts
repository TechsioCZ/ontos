import { ApplicationCompositionModuleSchema } from '@app/core-runtime';
import { moduleReleaseApiBaseUrl } from '@app/core-runtime/unit-service-fetch';
import {
  CounterpartiesProviderResponseSchema,
  PartiesProviderResponseSchema,
  loadCounterpartiesClientWithAuthorization,
  loadPartiesClientWithAuthorization,
} from '@app/party-registry/api/client';
import { Context, Duration, Effect, Layer, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from 'effect/http';

import { ShellProviderUnavailableError } from './provider-contracts.ts';
import type { ShellSearchProviderHandler, ShellSearchProviderRequest } from './provider-contracts.ts';
import { searchProviders } from './providers.ts';
import { OntosSearchReleaseFetch } from './release-fetch.ts';
import type { ShellInstalledCatalog } from '../modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { admitModuleApiRequest } from '../../src/module-api/admission.ts';

export class OntosSearchGateway extends Context.Service<
  OntosSearchGateway,
  ShellSearchProviderHandler & {
    readonly nativeClientForCatalog: (catalog: ShellInstalledCatalog) => HttpClient.HttpClient;
  }
>()('@app/shell-super-app/api/ontos-search/transport/OntosSearchGateway') {}

const sameRelease = Schema.toEquivalence(ApplicationCompositionModuleSchema);
const unavailable = (cause?: unknown) =>
  new ShellProviderUnavailableError(cause === undefined ? {} : { cause: Redacted.make(cause) });
const responseJson = Schema.fromJsonString(
  Schema.Union([PartiesProviderResponseSchema, CounterpartiesProviderResponseSchema]),
);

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
  const responseBody = response.body;
  if (
    !response.ok ||
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json'
  ) {
    if (responseBody !== null) {
      yield* Effect.tryPromise({
        catch: unavailable,
        try: responseBody.cancel.bind(responseBody),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(1),
          orElse: () => Effect.fail(unavailable()),
        }),
      );
    }
    return yield* unavailable();
  }
  if (responseBody === null) {
    return yield* unavailable();
  }
  const nativeResponse = HttpClientResponse.fromWeb(request, response);
  const text = yield* nativeResponse.text.pipe(
    Effect.mapError(unavailable),
    Effect.timeoutOrElse({
      duration: Duration.seconds(30),
      orElse: () => Effect.fail(unavailable()),
    }),
  );
  // Generated clients own decoding; this strict boundary also rejects fields their default parser may strip.
  yield* Schema.decodeUnknownEffect(responseJson, { onExcessProperty: 'error' })(text).pipe(
    Effect.mapError(unavailable),
  );
  return nativeResponse;
});

export const OntosSearchGatewayLive = Layer.effect(
  OntosSearchGateway,
  Effect.gen(function* makeOntosSearchGateway() {
    const transport = yield* OntosSearchReleaseFetch;
    const dispatch = Effect.fn('OntosSearchTransport.dispatch')(function* dispatch(
      catalog: ShellInstalledCatalog,
      request: HttpClientRequest.HttpClientRequest,
      signal: AbortSignal,
    ) {
      const bodyAbort = new AbortController();
      const webRequest = yield* HttpClientRequest.toWeb(request, {
        signal: AbortSignal.any([signal, bodyAbort.signal]),
      });
      const url = new URL(webRequest.url);
      const prefix = shellAuthenticationApiContract.apiPrefix;
      if (!url.pathname.startsWith(`${prefix}/module-api/`)) {
        return yield* unavailable();
      }
      url.pathname = url.pathname.slice(prefix.length);
      const target = yield* admitModuleApiRequest(new Request(url, webRequest), catalog.composition);
      if (target.module.moduleId !== 'party.registry' || target.module.deployment.appId !== 'party-registry') {
        return yield* unavailable();
      }
      const response = yield* transport.fetch(target.forwardedRequest, target.module);
      return yield* readOwnerResponse(request, response).pipe(
        // A body deadline is a typed failure, not an interrupted HttpClient dispatch. Abort the
        // actual owner request too: cancelling a locked Web body directly cannot stop its reader.
        Effect.onError(() => Effect.sync(() => bodyAbort.abort())),
      );
    });
    const nativeClientForCatalog = (catalog: ShellInstalledCatalog) =>
      HttpClient.make((request, _url, signal) =>
        dispatch(catalog, request, signal).pipe(
          Effect.mapError(
            (cause) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ cause: Redacted.make(cause), request }),
              }),
          ),
        ),
      ).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl('https://module.invalid')));
    return {
      nativeClientForCatalog,
      search: Effect.fn('OntosSearchTransport.search')(function* search(input: ShellSearchProviderRequest) {
        yield* validateReleaseBinding(input);
        if (input.appId !== 'party-registry' || input.moduleId !== 'party.registry') {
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
          return yield* loadPartiesClientWithAuthorization(
            payload,
            Redacted.value(input.authorization),
            input.correlationId,
            {
              baseUrl: moduleReleaseApiBaseUrl(input.appId, input.release.deployment.buildMarker),
              compositionRevision: input.compositionRevision,
            },
          ).pipe(Effect.mapError(unavailable));
        }
        if (
          input.searchKey === 'party.registry.counterparties' &&
          input.contributionKey === 'party.registry.search.counterparties' &&
          input.resourceType === 'party.registry.counterparty'
        ) {
          const filtered = input.role === undefined ? payload : { ...payload, role: input.role };
          return yield* loadCounterpartiesClientWithAuthorization(
            filtered,
            Redacted.value(input.authorization),
            input.correlationId,
            {
              baseUrl: moduleReleaseApiBaseUrl(input.appId, input.release.deployment.buildMarker),
              compositionRevision: input.compositionRevision,
            },
          ).pipe(Effect.mapError(unavailable));
        }
        return yield* unavailable();
      }),
    };
  }),
);
