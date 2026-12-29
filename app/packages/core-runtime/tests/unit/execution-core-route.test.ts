import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import {
  isTrustedSystemPrincipalContext,
  readVerifiedGatewayCompositionRevision,
  trustResolvedSystemPrincipalContext,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';
import type { CallRouteRequest, CoreRunRead, RouteAnswer } from '../../src/execution/contract.ts';
import { coreCallRouteFor, readErrorProblem } from '../../src/execution/core-route.ts';
import { RouteAnswerSchema } from '../../src/execution/module-call-route.ts';
import { assetPublicUseRead } from '../../src/generated-reads/asset-public-use.ts';
import { deliveryStateRead } from '../../src/generated-reads/delivery-state.ts';
import { legalEntityDetailRead } from '../../src/generated-reads/legal-entity-detail.ts';
import { legalEntityRegistrationCountryRead } from '../../src/generated-reads/legal-entity-registration-country.ts';
import { coreOperationRegistrations, isGenuineCoreOperation } from '../../src/modules/module-operation-execution.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { governedReadRegistration } from '../../src/reads/definition.ts';
import { ReadHandlerNotFound, ReadInputValidationError, ReadPolicyDenied } from '../../src/reads/errors.ts';
import { makeReadRuntime } from '../../src/reads/runtime.ts';
import { coreOperations } from '../../src/sdk/core-operations.ts';
import type { AnyReadOperationRef } from '../../src/sdk/index.ts';
import { makeTestBoundAccessGate } from '../../src/testing/access-gate.ts';
import { makeTestDatabase } from '../support/database.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

/**
 * Core's in-process route: a Core operation runs through the read runtime's own `runRead` with the
 * execution's principal, under the Core read's own decision and field groups, and its answer comes
 * back encoded by the operation's response schema or as the problem a provider would answer.
 */

const tenantId = '00000000-0000-4000-8000-000000000001';
const principalId = '00000000-0000-4000-8000-000000000004';

const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '00000000-0000-4000-8000-000000000005',
  authContextRef: 'better-auth-session:core-route',
  authMethod: 'session',
  principalId,
  tenantId,
});
const scope: OperationalScope = Object.freeze({
  ...principal,
  correlationId: 'correlation-core',
  traceId: 'trace-core',
});
const legalEntityRef = {
  moduleId: 'core.identity',
  resourceId: '00000000-0000-4000-8000-000000000002',
  resourceType: 'core.identity.legal-entity',
  tenantId,
};
/** The legal entity read's answer, encoded by its response schema as the route must answer it. */
const legalEntityAnswer = Schema.encodeSync(coreOperations.legalEntityDetail.response)({
  legalEntityRef: Schema.decodeUnknownSync(coreOperations.legalEntityDetail.request)({ legalEntityRef }).legalEntityRef,
  legalName: 'Example Manufacturing',
  status: 'active',
});
const operationAt = DateTime.toDateUtc(DateTime.makeUnsafe(Date.parse('2026-11-03T09:00:00.000Z')));

const makeRuntime = Effect.fn('CoreRouteSuite.makeRuntime')(function* makeRuntime(
  accessDecision: ReturnType<typeof makeTestBoundAccessGate>['bound'],
) {
  const database = {
    executor: yield* makeTestDatabase((text) => {
      if (text.includes("current_setting('transaction_isolation')")) {
        return Effect.succeed([{ isolation: 'read committed', role: 'ontos_runtime' }]);
      }
      // A session-setting role installs its scope and reads back the connected role in one statement.
      if (text.includes('set_config')) {
        return Effect.succeed([{ legal_entity_id: '', role: 'ontos_runtime', tenant_id: tenantId }]);
      }
      if (text.includes('"legal_entities"')) {
        return Effect.succeed([{ legalName: 'Example Manufacturing', status: 'active', welcome: null }]);
      }
      return text.includes('current_setting') || text === 'select transaction_timestamp() as operation_at'
        ? Effect.succeed([
            { legal_entity_id: '', operation_at: operationAt, role: 'ontos_runtime', tenant_id: tenantId },
          ])
        : Effect.succeed([]);
    }),
  };
  return makeReadRuntime(
    database,
    openModuleEntrypointGateway,
    { resolve: () => Effect.succeed(scope) },
    {
      legalEntities: () => Effect.succeed([]),
      modules: () => Effect.succeed([]),
      resources: () => Effect.succeed([]),
      tenants: () => Effect.succeed([]),
    },
    { accessDecision, databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT },
  );
});

/** The read runtime's own `runRead`, recording what the route handed it. */
type Runtime = Effect.Success<ReturnType<typeof makeRuntime>>;

/** The read runtime's own `runRead`, as the read runtime hands it to the route. */
const coreRunReadOf =
  (runtime: Runtime): CoreRunRead =>
  (input) =>
    runtime.runRead({ ...input, registration: governedReadRegistration(input.registration) });

/** The same, recording what the route handed it. */
const recordingRunRead = (runtime: Runtime) => {
  const seen: Parameters<CoreRunRead>[0][] = [];
  const run = coreRunReadOf(runtime);
  const runRead: CoreRunRead = (input) => {
    seen.push(input);
    return run(input);
  };
  return { runRead, seen };
};

const [answeredSchema, problemSchema] = RouteAnswerSchema.members;
const isAnswered = Schema.is(answeredSchema);
const isProblem = Schema.is(problemSchema);
const statusOf = (answer: RouteAnswer): number | undefined => (isProblem(answer) ? answer.status : undefined);

const requestOf = (operation: AnyReadOperationRef, encodedInput: Schema.Json): CallRouteRequest => ({
  caller: { kind: 'in_process' },
  encodedInput,
  execution: {
    callerSource: { _tag: 'RequestPrincipal', principal },
    facts: {
      compositionRevision: 'a'.repeat(64),
      identity: { _tag: 'Request', via: 'workload' },
      operationKey: 'commerce.pricing.api.price-result-lookup',
      owningModuleKey: 'commerce.pricing',
    },
    scope,
  },
  operation,
  requirement: {
    callers: [],
    compositionRevision: 'a'.repeat(64),
    consumerAppId: 'commerce-pricing',
    provider: operation.provider,
    providerAppId: operation.provider.moduleId,
    requirementKey: 'commerce.pricing.requirement.core',
  },
});

const allowAll = () => makeTestBoundAccessGate({ defaultAnswer: { outcome: 'ALLOWED' } }).bound;

it('lets only the outbox delivery-state Read bind the caller (AD-8)', () => {
  expect(
    coreOperationRegistrations
      .filter((registration) => registration.bindsCaller === true)
      .map((registration) => registration.operation.provider.entrypointKey),
  ).toEqual([coreOperations.outboxDeliveryState.provider.entrypointKey]);
  expect(
    coreOperationRegistrations.find((registration) => registration.registration === legalEntityDetailRead),
  ).not.toHaveProperty('bindsCaller');
});

it('pairs each Core operation with the genuine Core read that answers it, by the same wire schemas', () => {
  expect(coreOperationRegistrations).toEqual([
    { operation: coreOperations.assetPublicUse, registration: assetPublicUseRead },
    { operation: coreOperations.legalEntityDetail, registration: legalEntityDetailRead },
    {
      operation: coreOperations.legalEntityRegistrationCountry,
      registration: legalEntityRegistrationCountryRead,
    },
    {
      bindsCaller: true,
      operation: coreOperations.outboxDeliveryState,
      registration: deliveryStateRead,
    },
  ]);
  expect(isGenuineCoreOperation(assetPublicUseRead)).toBe(true);
  expect(isGenuineCoreOperation(deliveryStateRead)).toBe(true);
  expect(isGenuineCoreOperation(legalEntityDetailRead)).toBe(true);
  expect(isGenuineCoreOperation(legalEntityRegistrationCountryRead)).toBe(true);
  const { descriptor } = legalEntityDetailRead;
  expect({
    entrypointKey: descriptor.entrypoint.entrypointKey,
    moduleId: descriptor.owningModuleKey,
    schemaVersion: descriptor.schemaVersion,
  }).toEqual(coreOperations.legalEntityDetail.provider);
  expect(descriptor.inputSchema).toBe(coreOperations.legalEntityDetail.request);
  expect(descriptor.resultSchema).toBe(coreOperations.legalEntityDetail.response);
});

it.effect('runs the Core read with the execution principal and encodes its answer by the response schema', () =>
  Effect.gen(function* runsAsExecution() {
    const runtime = yield* makeRuntime(allowAll());
    const { runRead, seen } = recordingRunRead(runtime);
    const answer = yield* coreCallRouteFor(runRead).send(
      requestOf(coreOperations.legalEntityDetail, { legalEntityRef }),
    );
    expect(isAnswered(answer)).toBe(true);
    expect(answer).toMatchObject({ encoded: legalEntityAnswer });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.principal).toBe(principal);
    expect(seen[0]?.registration).toBe(legalEntityDetailRead);
    expect(seen[0]?.transport).toEqual({ correlationId: 'correlation-core', traceId: 'trace-core' });
  }),
);

it.effect('runs the Core read under the receiving audience of the outer read', () =>
  Effect.gen(function* forwardsAudience() {
    const runtime = yield* makeRuntime(allowAll());
    const { runRead, seen } = recordingRunRead(runtime);
    const request = requestOf(coreOperations.legalEntityDetail, { legalEntityRef });
    yield* coreCallRouteFor(runRead).send({
      ...request,
      execution: {
        ...request.execution,
        callerSource: { _tag: 'RequestPrincipal', audience: 'commerce-pricing', principal },
      },
    });
    expect(seen[0]?.audience).toBe('commerce-pricing');
  }),
);

it.effect('maps the Core read failures to problems: denied 403, not found 404', () =>
  Effect.gen(function* failures() {
    const denied = yield* makeRuntime(makeTestBoundAccessGate({ defaultAnswer: { outcome: 'DENIED' } }).bound);
    const deniedAnswer = yield* coreCallRouteFor(coreRunReadOf(denied)).send(
      requestOf(coreOperations.legalEntityDetail, { legalEntityRef }),
    );
    expect(isProblem(deniedAnswer)).toBe(true);
    expect(deniedAnswer).toMatchObject({ code: 'ReadPermissionDenied', status: 403 });
    const allowed = yield* makeRuntime(allowAll());
    const foreign = { ...legalEntityRef, tenantId: '00000000-0000-4000-8000-000000000099' };
    const notFound = yield* coreCallRouteFor(coreRunReadOf(allowed)).send(
      requestOf(coreOperations.legalEntityDetail, { legalEntityRef: foreign }),
    );
    expect(statusOf(notFound)).toBe(404);
  }),
);

it('maps every kind of Read error to its status', () => {
  expect(statusOf(readErrorProblem(new ReadHandlerNotFound({ code: 'read_handler_not_found', reason: 'gone' })))).toBe(
    404,
  );
  expect(statusOf(readErrorProblem(new ReadInputValidationError({ code: 'read_input_invalid', reason: 'bad' })))).toBe(
    400,
  );
  expect(
    statusOf(
      readErrorProblem(
        new ReadPolicyDenied({ code: 'read_policy_denied', httpStatus: 422, policyReasonCode: 'x', reason: 'no' }),
      ),
    ),
  ).toBe(422);
});

it.effect('answers 404 for an unknown Core operation without running anything', () =>
  Effect.gen(function* unknownKey() {
    const runtime = yield* makeRuntime(allowAll());
    const { runRead, seen } = recordingRunRead(runtime);
    const unknown = {
      ...coreOperations.legalEntityDetail,
      provider: { ...coreOperations.legalEntityDetail.provider, entrypointKey: 'core.identity.api.unknown' },
    };
    expect(statusOf(yield* coreCallRouteFor(runRead).send(requestOf(unknown, { legalEntityRef })))).toBe(404);
    const otherVersion = {
      ...coreOperations.legalEntityDetail,
      provider: { ...coreOperations.legalEntityDetail.provider, schemaVersion: '2' },
    };
    expect(statusOf(yield* coreCallRouteFor(runRead).send(requestOf(otherVersion, { legalEntityRef })))).toBe(404);
    expect(seen).toHaveLength(0);
  }),
);

it.effect('binds the calling operation own module to the delivery-state read, whatever the request names', () =>
  Effect.gen(function* bindsCaller() {
    const runtime = yield* makeRuntime(allowAll());
    const { runRead, seen } = recordingRunRead(runtime);
    const request = requestOf(coreOperations.outboxDeliveryState, {
      consumerModuleKey: 'party.registry',
      subjectResourceIds: ['result-1'],
      subjectResourceType: 'commerce.pricing.price-result',
    });
    yield* coreCallRouteFor(runRead).send(request);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.registration).toBe(deliveryStateRead);
    expect(seen[0]?.input).toEqual({
      consumerModuleKey: 'commerce.pricing',
      request: {
        consumerModuleKey: 'party.registry',
        subjectResourceIds: ['result-1'],
        subjectResourceType: 'commerce.pricing.price-result',
      },
    });
  }),
);

it.effect(
  'runs the tenant-wide delivery-state read without the caller company and without asking the access engine',
  () =>
    Effect.gen(function* tenantWide() {
      const gate = makeTestBoundAccessGate({ defaultAnswer: { outcome: 'DENIED' } });
      const runtime = yield* makeRuntime(gate.bound);
      const { runRead, seen } = recordingRunRead(runtime);
      const inCompany = { ...principal, legalEntityId: legalEntityRef.resourceId };
      const request = requestOf(coreOperations.outboxDeliveryState, {
        subjectResourceIds: ['result-1'],
        subjectResourceType: 'commerce.pricing.price-result',
      });
      const answer = yield* coreCallRouteFor(runRead).send({
        ...request,
        execution: { ...request.execution, callerSource: { _tag: 'RequestPrincipal', principal: inCompany } },
      });
      expect(isAnswered(answer)).toBe(true);
      expect(seen[0]?.principal).toEqual(principal);
      // a storefront caller leaves its storefront behind with its company: a principal context never holds one alone
      const inStorefront = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        ...inCompany,
        trustedStorefrontId: 'storefront-a',
      });
      const fromStorefront = yield* coreCallRouteFor(runRead).send({
        ...request,
        execution: { ...request.execution, callerSource: { _tag: 'RequestPrincipal', principal: inStorefront } },
      });
      expect(isAnswered(fromStorefront)).toBe(true);
      expect(seen.at(-1)?.principal).toEqual(principal);
      // and what it runs with is a principal context the schema accepts
      yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(seen.at(-1)?.principal);
      // a Core read with a capability keeps the caller's company
      yield* coreCallRouteFor(runRead).send({
        ...requestOf(coreOperations.legalEntityDetail, { legalEntityRef }),
        execution: { ...request.execution, callerSource: { _tag: 'RequestPrincipal', principal: inCompany } },
      });
      expect(seen.at(-1)?.principal).toEqual(inCompany);
    }),
);

it.effect('asks for public use without the caller company, which that tenant-wide read does not accept', () =>
  Effect.gen(function* publicUse() {
    const runtime = yield* makeRuntime(allowAll());
    const { runRead, seen } = recordingRunRead(runtime);
    const request = requestOf(coreOperations.assetPublicUse, { mediaAssetRefs: [] });
    const inStorefront = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      ...principal,
      legalEntityId: legalEntityRef.resourceId,
      trustedStorefrontId: 'storefront-a',
    });
    yield* coreCallRouteFor(runRead).send({
      ...request,
      execution: { ...request.execution, callerSource: { _tag: 'RequestPrincipal', principal: inStorefront } },
    });
    expect(seen.at(-1)?.principal).toEqual(principal);
    expect(seen.at(-1)?.input).toEqual({ mediaAssetRefs: [] });
  }),
);

it.effect('keeps the trust of a sealed principal on a read that forbids a company', () =>
  Effect.gen(function* keepsTrust() {
    const runtime = yield* makeRuntime(allowAll());
    const { runRead, seen } = recordingRunRead(runtime);
    const route = coreCallRouteFor(runRead);
    const sendAs = (operation: AnyReadOperationRef, encodedInput: Schema.Json, caller: typeof principal) => {
      const request = requestOf(operation, encodedInput);
      return route.send({
        ...request,
        execution: { ...request.execution, callerSource: { _tag: 'RequestPrincipal', principal: caller } },
      });
    };
    const workload = trustResolvedSystemPrincipalContext(
      yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
        authContextRef: 'job:channel-publication:run:run-1',
        authMethod: 'system',
        principalId,
        tenantId,
      }),
    );
    const deliveryState = { subjectResourceIds: ['result-1'], subjectResourceType: 'commerce.pricing.price-result' };
    // a system context never names a company, so there is nothing to strip: it must arrive as it was sealed
    for (const [operation, input] of [
      [coreOperations.assetPublicUse, { mediaAssetRefs: [] }],
      [coreOperations.outboxDeliveryState, deliveryState],
    ] as const) {
      expect(statusOf(yield* sendAs(operation, input, workload))).toBeUndefined();
      expect(isTrustedSystemPrincipalContext(seen.at(-1)?.principal)).toBe(true);
    }
    const revision = 'b'.repeat(64);
    const verified = trustVerifiedGatewayPrincipalContext(
      yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
        ...principal,
        legalEntityId: legalEntityRef.resourceId,
        trustedStorefrontId: 'storefront-a',
      }),
      revision,
    );
    yield* sendAs(coreOperations.assetPublicUse, { mediaAssetRefs: [] }, verified);
    expect(readVerifiedGatewayCompositionRevision(seen.at(-1)?.principal)).toBe(revision);
    expect(seen.at(-1)?.principal).toEqual(principal);
  }),
);

it.effect('runs a caller whose route scope is bound to its company on a read that forbids a company', () =>
  Effect.gen(function* companyRouteScope() {
    const runtime = yield* makeRuntime(allowAll());
    const { runRead, seen } = recordingRunRead(runtime);
    const route = coreCallRouteFor(runRead);
    const revision = 'c'.repeat(64);
    const company = legalEntityRef.resourceId;
    const caller = trustVerifiedGatewayPrincipalContext(
      yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
        authBindingId: '00000000-0000-4000-8000-000000000006',
        authContextRef: 'api-key:route-scope',
        authenticationNamespaceId: '00000000-0000-4000-8000-000000000007',
        authMethod: 'api_key',
        legalEntityId: company,
        principalId,
        tenantId,
      }),
      revision,
      undefined,
      undefined,
      undefined,
      {
        legalEntityId: company,
        operations: [coreOperations.assetPublicUse, coreOperations.outboxDeliveryState].map(({ provider }) => ({
          entrypointKey: provider.entrypointKey,
          schemaVersion: provider.schemaVersion,
        })),
        principalId,
        routeId: '00000000-0000-4000-8000-000000000008',
        routeKey: 'route-key',
        routeRevision: 'route-revision',
        sourceRouteId: '00000000-0000-4000-8000-000000000009',
        sourceRouteRevision: 'source-revision',
        tenantId,
      },
    );
    const deliveryState = { subjectResourceIds: ['result-1'], subjectResourceType: 'commerce.pricing.price-result' };
    for (const [operation, input] of [
      [coreOperations.assetPublicUse, { mediaAssetRefs: [] }],
      [coreOperations.outboxDeliveryState, deliveryState],
    ] as const) {
      const request = requestOf(operation, input);
      // what the read's runtime answers is not the subject here: the route must reach it, not throw on the way
      yield* route.send({
        ...request,
        execution: { ...request.execution, callerSource: { _tag: 'RequestPrincipal', principal: caller } },
      });
      // the read runs tenant-wide, without the company it forbids and the company-bound route scope that named it
      expect(seen.at(-1)?.principal.legalEntityId).toBeUndefined();
      expect(readVerifiedGatewayCompositionRevision(seen.at(-1)?.principal)).toBe(revision);
    }
  }),
);

it.effect('leaves every other Core operation input as the caller encoded it', () =>
  Effect.gen(function* unbound() {
    const runtime = yield* makeRuntime(allowAll());
    const { runRead, seen } = recordingRunRead(runtime);
    yield* coreCallRouteFor(runRead).send(requestOf(coreOperations.legalEntityDetail, { legalEntityRef }));
    expect(seen[0]?.input).toEqual({ legalEntityRef });
  }),
);
