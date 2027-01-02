import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

import { OntosDeploymentIdentitySchema } from '@app/core-runtime';
// The platform barrel also loads Redis and its command modules in every fresh owner process.
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { layer as nodeHttpServerLayer } from '@effect/platform-node/NodeHttpServer';
import { runMain } from '@effect/platform-node/NodeRuntime';
import { layer as nodeServicesLayer } from '@effect/platform-node/NodeServices';
import { dispatchEffectBffRequest } from '@modern-js/bff-effect/effect-edge';
import type { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';
import { Config, Context, Effect, FileSystem, Layer, Option, Predicate, Ref, Schema } from 'effect';
import { FetchHttpClient, HttpEffect, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { startProcessDatabasePools } from '../../zerops/process-database-pools.mts';
import { holdC14ModuleCredential } from './symmy-c14-module-credential-channel.mts';

class ProductOwnerChildUnavailable extends Schema.TaggedError<ProductOwnerChildUnavailable>()(
  'ProductOwnerChildUnavailable',
  {
    reason: Schema.String,
  },
) {}
const unavailable = () =>
  new ProductOwnerChildUnavailable({ reason: 'The actual C14 owner fixture receiver is unavailable' });

type CreateNativeHandler = ReturnType<typeof assembleEffectBffRuntime>['createHandler'];
const ownerModuleSchema = Schema.Struct({
  assembly: Schema.Struct({
    createHandler: Schema.declare<CreateNativeHandler>((value): value is CreateNativeHandler =>
      Predicate.isFunction(value),
    ),
  }),
  marker: OntosDeploymentIdentitySchema,
});
const publicProblemSchema = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Int),
  title: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
});
const AssortmentStaleFactBodySchema = Schema.Union([
  Schema.Struct({ group: Schema.Struct({ currentState: Schema.Literal('ARCHIVED') }) }),
  Schema.Struct({ outcome: Schema.Literal('NOT_CURRENT') }),
]);
const committedResponseLost = 'committed-response-lost';
const originalResponseRecovered = 'original-response-recovered';
const currentOutcome = Schema.Struct({ _tag: Schema.Literals(['ABSENT', 'CustomerProfileSourceForbiddenProblem']) });
const outputSchema = Schema.Union([
  Schema.Struct({ path: Schema.String, type: Schema.Literal('owner-read') }),
  Schema.Struct({
    type: Schema.Literals([
      'customer-admission',
      'subject-admission',
      'customer-eligibility',
      'fixture-vies-lookup',
      'ABSENT',
      'CustomerProfileSourceForbiddenProblem',
    ]),
  }),
  Schema.Struct({
    path: Schema.String,
    state: Schema.Literals(['ARCHIVED', 'NOT_CURRENT']),
    type: Schema.Literal('assortment-stale-fact'),
  }),
  Schema.Struct({
    method: Schema.String,
    path: Schema.String,
    problem: publicProblemSchema,
    status: Schema.Int,
    type: Schema.Literal('owner-http-problem'),
  }),
  Schema.Struct({
    path: Schema.String,
    status: Schema.Int,
    type: Schema.Literals([committedResponseLost, originalResponseRecovered]),
  }),
  Schema.Struct({ marker: OntosDeploymentIdentitySchema, port: Schema.Int, type: Schema.Literal('ready') }),
]);
const encodeOutput = Schema.encodeEffect(Schema.fromJsonString(outputSchema));
const sendOutput = Effect.fn('SymmyC14ProductOwnerChild.output')(function* sendOutput(value: typeof outputSchema.Type) {
  const line = yield* encodeOutput(value);
  yield* Effect.sync(() => process.stdout.write(`${line}\n`));
});

// Exercise Party's real VIES adapter, but never send a fixture identifier to the public provider.
const fixtureVies = HttpEffect.toWebHandler(
  HttpServerRequest.schemaBodyJson(
    Schema.Struct({ countryCode: Schema.Literal('CZ'), vatNumber: Schema.Literal('12345679') }),
    { onExcessProperty: 'error' },
  ).pipe(
    Effect.tap(() => sendOutput({ type: 'fixture-vies-lookup' })),
    Effect.flatMap((identity) => HttpServerResponse.json({ ...identity, valid: true })),
  ),
);

const observeCustomerRequest = Effect.fn('SymmyC14ProductOwnerChild.customerRequest')(function* customerRequest(
  traceProblems: boolean,
  path: string,
) {
  if (traceProblems) {
    if (path.endsWith('/actions/admit-symmy-job')) {
      yield* sendOutput({ type: 'customer-admission' });
    } else if (path.endsWith('/actions/admit-source-processing-subjects')) {
      yield* sendOutput({ type: 'subject-admission' });
    } else if (path.endsWith('/reads/source-processing-eligibility')) {
      yield* sendOutput({ type: 'customer-eligibility' });
    }
  }
});
const observeCustomerCurrent = Effect.fn('SymmyC14ProductOwnerChild.customerCurrent')(function* customerCurrent(
  traceProblems: boolean,
  path: string,
  response: Response,
) {
  if (traceProblems && path.endsWith('/reads/customer-profile-source')) {
    const outcome = yield* Effect.tryPromise({
      catch: unavailable,
      try: async () => await Schema.decodeUnknownPromise(currentOutcome)(await response.clone().json()),
    }).pipe(Effect.option);
    if (Option.isSome(outcome)) {
      yield* sendOutput({ type: outcome.value._tag });
    }
  }
});

const observeAssortmentStaleFact = Effect.fn('SymmyC14ProductOwnerChild.observeAssortmentFact')(
  function* observeAssortmentFact(enabled: boolean, path: string, response: Response) {
    if (
      !enabled ||
      !response.ok ||
      !(path.endsWith('/reads/customer-group-detail') || path.endsWith('/reads/current-storefront-application'))
    ) {
      return;
    }
    const observed = yield* Effect.tryPromise({
      catch: unavailable,
      try: async () => await Schema.decodeUnknownPromise(AssortmentStaleFactBodySchema)(await response.clone().json()),
    }).pipe(Effect.option);
    if (Option.isSome(observed)) {
      const fact = observed.value;
      yield* sendOutput({
        path,
        state: 'group' in fact ? fact.group.currentState : fact.outcome,
        type: 'assortment-stale-fact',
      });
    }
  },
);

const receiver = Layer.effectDiscard(
  Effect.gen(function* serveActualOwner() {
    const artifact = yield* Config.String('ONTOS_C14_OWNER_ARTIFACT');
    const prefix = yield* Config.schema(
      Schema.Literals([
        '/catalog-api',
        '/commerce-cart-api',
        '/commerce-search-api',
        '/symmy-integration-api',
        '/pricing-api',
        '/party-registry-api',
        '/privacy-api',
        '/commerce-customer-context-api',
        '/price-group-catalog-api',
        '/inventory-api',
        '/assortment-api',
        '/availability-api',
        '/tax-api',
        '/commerce-market-catalog-api',
        '/storefront-registry-api',
        '/commerce-storefront-api-api',
        '/payment-term-catalog-api',
        '/content-api',
        '/promotion-api',
      ]),
      'ONTOS_C14_OWNER_PREFIX',
    );
    const port = yield* Config.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 1 })),
      'ONTOS_C14_OWNER_PORT',
    );
    yield* startProcessDatabasePools;
    const owner = yield* Effect.tryPromise({
      catch: unavailable,
      try: async () => await Schema.decodeUnknownPromise(ownerModuleSchema)(await import(pathToFileURL(artifact).href)),
    });
    // The owner's module key arrives on its private channel before it serves; the environment carries none.
    yield* holdC14ModuleCredential(owner.marker.appId);
    const app = yield* Effect.acquireRelease(
      Effect.try({ catch: unavailable, try: () => owner.assembly.createHandler() }),
      (handler) => Effect.promise(handler.dispose.bind(handler)),
    );
    const lost = yield* Ref.make(false);
    const faultMarker = yield* Config.option(Config.String('ONTOS_C14_RESPONSE_LOSS_MARKER'));
    const provisioningLost = yield* Ref.make(false);
    const provisioningFaultMarker = yield* Config.option(Config.String('ONTOS_C14_PROVISIONING_RESPONSE_LOSS_MARKER'));
    const faultOperation = yield* Config.schema(
      Schema.Literals([
        'catalog-create-product',
        'catalog-set-variant-localized-facts',
        'catalog-update-product',
        'customer-group-create',
        'inventory-import',
        'assortment-import',
        'tax-import',
        'party-create',
        'party-update',
        'counterparty-onboard',
        'counterparty-profile-create',
        'organization-ico-change',
      ]),
      'ONTOS_C14_RESPONSE_LOSS_OPERATION',
    ).pipe(Config.withDefault('catalog-create-product'));
    const partyReceiptRead = '/reads/party-source-effect-receipt';
    const faultPaths = {
      'assortment-import': { read: null, write: '/actions/import-symmy-rule' },
      'catalog-create-product': { read: '/reads/create-product-recovery', write: '/actions/create-product' },
      'catalog-set-variant-localized-facts': {
        read: '/reads/set-variant-localized-facts-recovery',
        write: '/actions/set-variant-localized-facts',
      },
      'catalog-update-product': { read: '/reads/update-product-recovery', write: '/actions/update-product' },
      'counterparty-onboard': {
        read: partyReceiptRead,
        write: '/actions/onboard-counterparty-customers-bulk',
      },
      'counterparty-profile-create': {
        read: '/reads/customer-profile-source',
        write: '/actions/create-counterparty-purchasing-profiles-bulk',
      },
      'customer-group-create': {
        read: '/reads/customer-group-definition-source',
        write: '/actions/create-customer-group',
      },
      'inventory-import': { read: '/reads/inventory-source-import-receipt', write: '/actions/import-source-assertion' },
      'organization-ico-change': {
        read: '/reads/organization-customer-profile-ico',
        write: '/actions/change-organization-customer-profile-ico',
      },
      'party-create': { read: partyReceiptRead, write: '/actions/create-parties-bulk' },
      'party-update': { read: partyReceiptRead, write: '/actions/update-parties-bulk' },
      'tax-import': { read: null, write: '/actions/import-seller-vat-regime-declarations' },
    } as const;
    const faultPath = faultPaths[faultOperation];
    const traceProblems = yield* Config.Boolean('ONTOS_C14_TRACE_PROBLEMS').pipe(Config.withDefault(false));
    const traceAssortmentFacts = yield* Config.Boolean('ONTOS_C14_TRACE_ASSORTMENT_FACTS').pipe(
      Config.withDefault(false),
    );
    const fs = yield* FileSystem.FileSystem;
    const dropCommittedWriteResponse = Effect.fn('SymmyC14ProductOwnerChild.dropCommittedWriteResponse')(
      function* dropCommittedWriteResponse(faultActive: boolean, path: string, response: Response) {
        if (!faultActive || !path.endsWith(faultPath.write) || !response.ok) {
          return false;
        }
        const firstLoss = !(yield* Ref.getAndSet(lost, true));
        if (firstLoss) {
          yield* sendOutput({ path, status: response.status, type: committedResponseLost });
        }
        return firstLoss || faultPath.read === null;
      },
    );
    const provisioningFault = Effect.gen(function* provisioningFaultActive() {
      return Option.isSome(provisioningFaultMarker) && (yield* fs.exists(provisioningFaultMarker.value));
    });
    const provisioningReceiptPath = '/reads/source-stock-item-provisioning-receipt';
    const dropProvisioningResponse = Effect.fn('SymmyC14ProductOwnerChild.dropProvisioningResponse')(
      function* dropProvisioningResponse(path: string, response: Response) {
        if (
          !(yield* provisioningFault) ||
          !path.endsWith('/actions/provision-source-stock-item') ||
          !response.ok ||
          (yield* Ref.getAndSet(provisioningLost, true))
        ) {
          return false;
        }
        yield* sendOutput({ path, status: response.status, type: committedResponseLost });
        return true;
      },
    );
    const blocksProvisioningReceipt = (path: string) =>
      Effect.gen(function* blockedReceipt() {
        return (
          path.endsWith(provisioningReceiptPath) && (yield* provisioningFault) && (yield* Ref.get(provisioningLost))
        );
      });
    const application = Effect.gen(function* actualOwnerRequest() {
      const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest);
      const path = new URL(request.url).pathname;
      // Every read this owner is asked for, so a test can show that a step asked it for none.
      if (path.includes('/reads/')) {
        yield* sendOutput({ path, type: 'owner-read' });
      }
      yield* observeCustomerRequest(traceProblems, path);
      if (yield* blocksProvisioningReceipt(path)) {
        return HttpServerResponse.empty({ status: 503 });
      }
      const faultActive = Option.isSome(faultMarker) && (yield* fs.exists(faultMarker.value));
      // This is a test transport outage, never an owner acceptance or a replacement authorization gate. It begins
      // with the lost write: a read before it, such as the current definitions a new admission is fenced on, passes.
      if (faultActive && faultPath.read !== null && path.endsWith(faultPath.read) && (yield* Ref.get(lost))) {
        return HttpServerResponse.empty({ status: 503 });
      }
      const response = yield* Effect.tryPromise({
        catch: unavailable,
        try: async () => {
          const requestContext =
            owner.marker.appId === 'party-registry'
              ? Context.make<unknown, typeof fetch>(FetchHttpClient.Fetch, async (input, init) => {
                  const outbound = new Request(input, init);
                  const url = new URL(outbound.url);
                  if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '') {
                    return await fetch(outbound, { redirect: 'error' });
                  }
                  if (
                    outbound.method === 'POST' &&
                    outbound.url === 'https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number'
                  ) {
                    return await fixtureVies(outbound);
                  }
                  return Response.error();
                })
              : undefined;
          return await dispatchEffectBffRequest(
            async (mounted) => await app.handler(mounted, requestContext),
            request,
            { prefix },
          );
        },
      });
      yield* observeAssortmentStaleFact(traceAssortmentFacts, path, response);
      yield* observeCustomerCurrent(traceProblems, path, response);
      if (traceProblems && response.status >= 400) {
        const problem = yield* Effect.tryPromise({
          catch: unavailable,
          try: async () => await Schema.decodeUnknownPromise(publicProblemSchema)(await response.clone().json()),
        }).pipe(Effect.option);
        if (Option.isSome(problem)) {
          yield* sendOutput({
            method: request.method,
            path,
            problem: problem.value,
            status: response.status,
            type: 'owner-http-problem',
          });
        }
      }
      if (
        (yield* dropProvisioningResponse(path, response)) ||
        (yield* dropCommittedWriteResponse(faultActive, path, response))
      ) {
        return HttpServerResponse.empty({ status: 503 });
      }
      if (path.endsWith(provisioningReceiptPath) && response.ok && (yield* Ref.get(provisioningLost))) {
        yield* sendOutput({ path, status: response.status, type: originalResponseRecovered });
      }
      if (
        faultOperation === 'catalog-set-variant-localized-facts' &&
        path.endsWith(faultPaths[faultOperation].read) &&
        response.ok &&
        (yield* Ref.get(lost))
      ) {
        yield* sendOutput({ path, status: response.status, type: originalResponseRecovered });
      }
      return HttpServerResponse.fromWeb(response);
    });
    yield* (yield* HttpServer.HttpServer).serve(application);
    yield* sendOutput({ marker: owner.marker, port, type: 'ready' });
  }),
);

const serverLayer = Layer.unwrap(
  Effect.gen(function* ownerServer() {
    const port = yield* Config.Number('ONTOS_C14_OWNER_PORT');
    return nodeHttpServerLayer(createServer, { host: '127.0.0.1', port });
  }),
);
runMain(receiver.pipe(Layer.provide(Layer.mergeAll(nodeServicesLayer, nodeCryptoLayer, serverLayer)), Layer.launch));
