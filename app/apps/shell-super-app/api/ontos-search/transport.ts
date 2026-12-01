import { ApplicationCompositionModuleSchema } from '@app/core-runtime';
import {
  CounterpartiesProviderRequestSchema,
  CounterpartiesProviderResponseSchema,
  CounterpartiesSearchApi,
  PartiesProviderRequestSchema,
  PartiesProviderResponseSchema,
  PartiesSearchApi,
} from '@app/party-registry/api';
import { Context, Duration, Effect, Layer, Redacted, Schema, Stream } from 'effect';

import { ShellProviderUnavailableError } from './provider-contracts.ts';
import type { ShellSearchProviderHandler, ShellSearchProviderRequest } from './provider-contracts.ts';
import { searchProviders } from './providers.ts';
import { OntosSearchReleaseFetch } from './release-fetch.ts';

export class OntosSearchGateway extends Context.Service<OntosSearchGateway, ShellSearchProviderHandler>()(
  '@app/shell-super-app/api/ontos-search/transport/OntosSearchGateway',
) {}

const sameRelease = Schema.toEquivalence(ApplicationCompositionModuleSchema);
const unavailable = (cause?: unknown) =>
  new ShellProviderUnavailableError(cause === undefined ? {} : { cause: Redacted.make(cause) });
const partiesEndpoint = PartiesSearchApi.groups.partiesSearch.endpoints.execute;
const counterpartiesEndpoint = CounterpartiesSearchApi.groups.counterpartiesSearch.endpoints.execute;
const partiesRequestJson = Schema.fromJsonString(PartiesProviderRequestSchema);
const counterpartiesRequestJson = Schema.fromJsonString(CounterpartiesProviderRequestSchema);
const partiesResponseJson = Schema.fromJsonString(PartiesProviderResponseSchema);
const counterpartiesResponseJson = Schema.fromJsonString(CounterpartiesProviderResponseSchema);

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

export const OntosSearchGatewayLive = Layer.effect(
  OntosSearchGateway,
  Effect.gen(function* makeOntosSearchGateway() {
    const transport = yield* OntosSearchReleaseFetch;
    const send = Effect.fn('OntosSearchTransport.send')(function* send(
      input: ShellSearchProviderRequest,
      endpoint: typeof partiesEndpoint | typeof counterpartiesEndpoint,
      body: string,
    ) {
      const request = new Request(`https://module.invalid/party-registry-api${endpoint.path}`, {
        body,
        headers: {
          authorization: Redacted.value(input.authorization),
          'content-type': 'application/json',
          'x-correlation-id': input.correlationId,
          'x-ontos-composition-revision': input.compositionRevision,
        },
        method: endpoint.method,
        redirect: 'manual',
      });
      const response = yield* transport.fetch(request, input.release).pipe(Effect.mapError(unavailable));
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
      return yield* Stream.fromReadableStream({
        evaluate: () => responseBody,
        onError: unavailable,
      }).pipe(
        Stream.decodeText(),
        Stream.mkString,
        Effect.timeoutOrElse({
          duration: Duration.seconds(30),
          orElse: () => Effect.fail(unavailable()),
        }),
      );
    });
    return {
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
          const body = yield* Schema.encodeEffect(partiesRequestJson)(payload).pipe(Effect.mapError(unavailable));
          const response = yield* send(input, partiesEndpoint, body);
          return yield* Schema.decodeUnknownEffect(partiesResponseJson, { onExcessProperty: 'error' })(response).pipe(
            Effect.mapError(unavailable),
          );
        }
        if (
          input.searchKey === 'party.registry.counterparties' &&
          input.contributionKey === 'party.registry.search.counterparties' &&
          input.resourceType === 'party.registry.counterparty'
        ) {
          const filtered = input.role === undefined ? payload : { ...payload, role: input.role };
          const body = yield* Schema.encodeEffect(counterpartiesRequestJson)(filtered).pipe(
            Effect.mapError(unavailable),
          );
          const response = yield* send(input, counterpartiesEndpoint, body);
          return yield* Schema.decodeUnknownEffect(counterpartiesResponseJson, { onExcessProperty: 'error' })(
            response,
          ).pipe(Effect.mapError(unavailable));
        }
        return yield* unavailable();
      }),
    };
  }),
);
