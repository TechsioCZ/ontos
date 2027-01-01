import { OntosModuleDeploymentContractSchema } from '@app/core-runtime';
import type { ApplicationComposition } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { deviceCookieOf } from './client-description.ts';

export const MODULE_API_REVISION_HEADER = 'x-ontos-composition-revision';

const hopByHopHeaders = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];
const governedHeaders = new Set([
  'authorization',
  'cookie',
  MODULE_API_REVISION_HEADER,
  'idempotency-key',
  'x-correlation-id',
  'x-trace-id',
]);
const connectionToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

export class ModuleApiDispatchError extends Schema.TaggedError<ModuleApiDispatchError>()('ModuleApiDispatchError', {
  cause: Schema.optionalKey(Schema.Defect()),
  reason: Schema.String,
  status: Schema.Literals([400, 404, 409, 503]),
}) {}

type ModuleContract = typeof OntosModuleDeploymentContractSchema.Type;

const decodeModuleContract = Schema.decodeEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema), {
  onExcessProperty: 'error',
});

/**
 * Each approved composition's decoded module contracts, by contract document. A composition is one immutable value
 * for as long as it is admitted, so each module's contract is decoded (its whole manifest checked) once per
 * composition instead of on every relayed request.
 */
// oxlint-disable-next-line effect-native/no-unmanaged-mutable-state -- Weakly keyed by the immutable approved composition: an entry lives exactly as long as that composition. expires: 2027-06-30.
const decodedContracts = new WeakMap<ApplicationComposition, Map<string, ModuleContract>>();

const moduleContractOf = Effect.fn('ModuleApi.moduleContract')(function* moduleContractOf(
  composition: ApplicationComposition,
  contractDocument: string,
) {
  const decoded = decodedContracts.get(composition) ?? new Map<string, ModuleContract>();
  decodedContracts.set(composition, decoded);
  const kept = decoded.get(contractDocument);
  if (kept !== undefined) {
    return kept;
  }
  const contract = yield* decodeModuleContract(contractDocument).pipe(
    Effect.mapError(
      (cause) =>
        new ModuleApiDispatchError({ cause, reason: 'Approved module credential contract is invalid', status: 503 }),
    ),
  );
  decoded.set(contractDocument, contract);
  return contract;
});

const moduleApiCookies = Effect.fn('ModuleApi.cookies')(function* moduleApiCookiesEffect(
  request: Request,
  composition: ApplicationComposition,
  contractDocument: string,
  relativePath: string,
) {
  const contract = yield* moduleContractOf(composition, contractDocument);
  const allowedCookies = new Set(
    (contract.manifest.publicSurface.apiCookieTransport ?? []).flatMap(({ cookieNames, routes }) =>
      routes.some(({ method, path }) => method === request.method && path === relativePath) ? cookieNames : [],
    ),
  );
  const selectedCookies = (request.headers.get('cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => allowedCookies.has(part.slice(0, part.indexOf('='))));
  if (new Set(selectedCookies.map((part) => part.slice(0, part.indexOf('=')))).size !== selectedCookies.length) {
    return yield* new ModuleApiDispatchError({ reason: 'Module credential cookie is ambiguous', status: 400 });
  }
  // The device cookie describes the browser for the owner's audit rows. It is no credential: it needs no declaration,
  // never refuses a request, and is not among the cookies the owner may set.
  const deviceCookie = deviceCookieOf(request.headers.get('cookie') ?? undefined);
  const relayedCookies = deviceCookie === undefined ? selectedCookies : [...selectedCookies, deviceCookie];
  return { cookieHeader: relayedCookies.join('; '), responseCookieNames: [...allowedCookies] };
});

/** Resolve only the reviewed native BFF convention under an admitted release, never an input URL. */
export const admitModuleApiRequest = Effect.fn('ModuleApi.admitRequest')(function* admitRequest(
  request: Request,
  composition: ApplicationComposition,
) {
  const url = new URL(request.url);
  const [, prefix, appId, encodedBuildMarker, ...endpoint] = url.pathname.split('/');
  if (
    prefix !== 'module-api' ||
    appId === undefined ||
    encodedBuildMarker === undefined ||
    encodedBuildMarker === '' ||
    !/^[a-z][a-z0-9-]*$/u.test(appId)
  ) {
    return yield* new ModuleApiDispatchError({ reason: 'Module API release path is invalid', status: 400 });
  }
  const buildMarker = yield* Effect.try({
    catch: (cause) =>
      new ModuleApiDispatchError({ cause, reason: 'Module API release marker is malformed', status: 400 }),
    try: () => decodeURIComponent(encodedBuildMarker),
  });
  if (request.headers.get(MODULE_API_REVISION_HEADER) !== composition.revision) {
    return yield* new ModuleApiDispatchError({ reason: 'Reload the document to use the active release', status: 409 });
  }
  const module = composition.modules.find((candidate) => candidate.deployment.appId === appId);
  if (module === undefined) {
    return yield* new ModuleApiDispatchError({ reason: 'Module is not admitted in the active release', status: 404 });
  }
  if (module.deployment.buildMarker !== buildMarker) {
    return yield* new ModuleApiDispatchError({ reason: 'Module executable release has changed', status: 409 });
  }
  const ownerPath = `/${endpoint.join('/')}`;
  const decodedPath = yield* Effect.try({
    catch: (cause) => new ModuleApiDispatchError({ cause, reason: 'Module API path is malformed', status: 400 }),
    try: () => decodeURIComponent(ownerPath),
  });
  const ownerPrefix = `/${appId}-api`;
  if (
    (ownerPath !== ownerPrefix && !ownerPath.startsWith(`${ownerPrefix}/`)) ||
    decodedPath.includes('\\') ||
    decodedPath.includes('%') ||
    decodedPath.split('/').some((segment) => segment === '.' || segment === '..') ||
    /%2f|%5c/iu.test(ownerPath)
  ) {
    return yield* new ModuleApiDispatchError({ reason: 'Module API path is outside the owning BFF', status: 400 });
  }
  const forwardedUrl = new URL(ownerPath, 'https://module.invalid');
  forwardedUrl.search = url.search;
  const connection = request.headers.get('connection');
  const connectionHeaders = connection === null ? [] : connection.split(',').map((token) => token.trim().toLowerCase());
  if (connectionHeaders.some((token) => !connectionToken.test(token) || governedHeaders.has(token))) {
    return yield* new ModuleApiDispatchError({ reason: 'Module API Connection header is invalid', status: 400 });
  }
  const { cookieHeader, responseCookieNames } = yield* moduleApiCookies(
    request,
    composition,
    module.contractDocument,
    ownerPath.slice(ownerPrefix.length),
  );
  const forwardedRequest = new Request(forwardedUrl, request);
  for (const name of ['cookie', 'host', ...hopByHopHeaders, ...connectionHeaders]) {
    forwardedRequest.headers.delete(name);
  }
  if (cookieHeader.length > 0) {
    forwardedRequest.headers.set('cookie', cookieHeader);
  }
  return { forwardedRequest, forwardedUrl, module, responseCookieNames };
});
