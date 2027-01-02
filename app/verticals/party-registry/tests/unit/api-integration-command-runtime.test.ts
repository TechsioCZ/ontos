import { partyRegistryBackendRegistration } from '../../vertical.runtime-declaration.ts';
import {
  ActionHandlerExecutionError,
  ActionIdempotencyKeyRequired,
  ActionInvocationNotFound,
  ActionInvocationPersistenceError,
  ActionPayloadValidationError,
  ActionPermissionCheckError,
  ActionPermissionDenied,
  ActionPolicyDenied,
  ActionPolicyEvaluationError,
  ActionRequestHashConflict,
  ActionRuntime,
  GatewayAssertionRedemptionService,
  GatewayAssertionRedemptionUnavailableError,
  GatewayAssertionReplayError,
  ModuleStateCheckUnavailableError,
  ModuleStateDeniedError,
  OperationAuthenticationRequired,
  OperationContextDenied,
  OperationContextInvalid,
  OperationContextUnavailable,
  ReadEvidencePersistenceError,
  ReadEvidenceValidationError,
  ReadHandlerExecutionError,
  ReadHandlerNotFound,
  ReadHandlerUnavailable,
  ReadInputValidationError,
  ReadPermissionDenied,
  ReadPermissionUnavailable,
  ReadPolicyDenied,
  ReadPolicyEvaluationError,
  ReadResultValidationError,
  ReadRuntime,
  TrustedPrincipalContextSchema,
} from '@app/core-runtime';
import { GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import type {
  ActionCoreError,
  ActionRuntimeService,
  GatewayAssertionRedemption,
  ReadCoreError,
  ReadRuntimeService,
} from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import type { ActionTestHarnessOptions } from '@app/core-runtime/testing/actions';
import { makeActiveApplicationCompositionLayer } from '@app/core-runtime/modules/active-application-composition';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import { makeOwnerApplicationCompositionFixture } from '@app/core-runtime/testing/module-contract';
import { NodeCrypto } from '@effect/platform-node';
import { HttpApi, HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { Clock, ConfigProvider, Context, Effect, Layer, Logger, Schema, Predicate } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { assert, expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';

import { ActionPrincipalVerifierLive } from '../../api/auth/action-principal.ts';
import { organizationEngagementMutationsLive } from '../../api/engagement-profile-server.ts';
import { partyRegistryCommandRecoveryLive, partyRegistryCommandsLive } from '../../api/party-command-server.ts';
import { partyMatchDecisionReadApiLive } from '../../api/party-match-decision-read-server.ts';
import { partyRegistryApi } from '../../shared/api.ts';
import { PartyMatchDecisionRequestSchema } from '../../shared/apis/party-match-decision.ts';
import { PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT } from '@app/party-registry-identity-contracts';
import {
  PartyCommandInvalidRequestProblemSchema,
  ResolvePartyCommandCommitResultSchema,
} from '../../shared/command-api.ts';
import {
  PartyEvidenceInsufficient,
  PartyPersistenceUnavailable,
  PartySchema,
} from '../../shared/domain/identity-contracts.ts';
import { RuleKeySchema } from '../../shared/domain/matching-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import type { PartyMatchDecisionRecordSchema } from '../../shared/domain/matching-contracts.ts';
import { PartyAliasWriteRejected } from '../../shared/domain/merge-alias-resolution.ts';
import { archivePartyAction } from '../../src/actions/archive-party.action.ts';
import { createPartyAction } from '../../src/actions/create-party.action.ts';

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const principal = {
  authBindingId: 'a1000000-0000-4000-8000-000000000001',
  authContextRef: 'better-auth-session:party-command-test',
  authMethod: 'session',
  principalId: 'a2000000-0000-4000-8000-000000000001',
  tenantId: 'a3000000-0000-4000-8000-000000000001',
} as const;

const partyRef = {
  moduleId: 'party.registry',
  resourceId: 'a4000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.party',
  tenantId: principal.tenantId,
} as const;

const otherPartyRef = {
  ...partyRef,
  resourceId: 'a4000000-0000-4000-8000-000000000002',
} as const;

const archivePayload = {
  partyRef,
  expectedRevision: 1,
  reason: 'No longer active',
};

const archivedParty = Schema.decodeSync(PartySchema)({
  partyRef,
  archivedAt: '2026-09-01T00:00:00.000Z',
  createdAt: '2026-09-01T00:00:00.000Z',
  businessName: 'Example organization',
  displayName: 'Example organization',
  firstName: null,
  lastName: null,
  partyType: 'ORGANIZATION' as const,
  revision: 1,
  updatedAt: '2026-09-01T00:00:00.000Z',
});

const createPayload = {
  candidate: {
    businessName: 'Example organization',
    evidenceRefs: ['document:verified'],
    officialIdentifiers: [],
    partyType: 'ORGANIZATION',
    provenance: { method: 'DOCUMENT', source: 'operator' },
    validFrom: '2026-09-01T00:00:00.000Z',
  },
} as const;

const relationshipPayload = {
  fromPartyRef: partyRef,
  provenance: { method: 'DOCUMENT', source: 'operator' },
  relationshipType: 'CONTACT_PERSON_OF',
  toPartyRef: otherPartyRef,
  validFrom: '2026-09-01T00:00:00.000Z',
  validTo: null,
} as const;

const legacyContactPayload = {
  contactPoint: { preferred: false, type: 'EMAIL', value: 'declared@example.com' },
  partyRef,
  privacyClassification: 'PERSONAL',
  provenance: { authoritative: false, method: 'MANUAL_CONFIRMATION', source: 'USER_ASSERTION' },
  validFrom: '2026-09-01T00:00:00.000Z',
  verification: { state: 'UNVERIFIED' },
} as const;

type CommandTestPayload =
  | Readonly<Record<string, never>>
  | typeof archivePayload
  | typeof legacyContactPayload
  | typeof createPayload
  | typeof relationshipPayload
  | Readonly<{
      candidate: Omit<(typeof createPayload)['candidate'], 'businessName'> & {
        readonly businessName: string;
      };
    }>;

type EngagementTestPayload =
  | Readonly<{ partyRef: typeof partyRef }>
  | Readonly<{
      profileRef: {
        readonly moduleId: 'party.registry';
        readonly resourceId: string;
        readonly resourceType: 'party.registry.organization-engagement-profile';
        readonly tenantId: string;
      };
    }>;

const makeMissingDecisionReadRuntime = () => {
  let reads = 0;
  const readRuntime: ReadRuntimeService = {
    runRead: () =>
      Effect.suspend(() => {
        reads += 1;
        return Effect.fail(
          new ReadHandlerNotFound({
            code: 'read_handler_not_found',
            reason: 'No fixture decision',
          }),
        );
      }),
  };
  return { readCount: () => reads, readRuntime };
};

const issuer = 'https://shell.ontos.test';
const partyOwnerComposition = makeOwnerApplicationCompositionFixture({
  appId: ultramodernApiMarker.appId,
  buildMarker: ultramodernApiMarker.buildMarker,
  ownerRegistration: partyRegistryBackendRegistration,
});
const partyCompositionSnapshot = partyOwnerComposition.pipe(Effect.map(({ snapshot }) => snapshot));
const makePartyActionTestHarness = Effect.fn('PartyCommandTest.makeHarness')(function* makeHarness(
  options: ActionTestHarnessOptions = {},
) {
  const owner = yield* partyOwnerComposition;
  return yield* makeActionTestHarness({
    ...options,
    applicationComposition: owner.applicationComposition,
    expectedDeployment: owner.expectedDeployment,
    ownerRegistration: owner.ownerRegistration,
  });
});
const actionPrincipalVerifierTestLayer = Layer.mergeAll(
  ActionPrincipalVerifierLive,
  makeActiveApplicationCompositionLayer(partyCompositionSnapshot),
).pipe(Layer.provide(ActiveApplicationCompositionSourceLive), Layer.provide(FetchHttpClient.layer));

const actionSlugs = [
  'accept-retail-enrollment-evidence',
  'add-contact-point',
  'add-party-official-identifier',
  'archive-party',
  'confirm-duplicate-parties',
  'correct-party-fact',
  'counterparty-create',
  'counterparty-customer-onboard',
  'counterparty-role-add',
  'counterparty-role-end',
  'create-parties-bulk',
  'create-party',
  'create-party-relationship',
  'dismiss-duplicate-candidate',
  'end-contact-point',
  'end-party-official-identifier',
  'end-party-relationship',
  'mark-duplicate-candidate-needs-evidence',
  'match-party',
  'onboard-counterparty-customers-bulk',
  'replace-party-official-identifier',
  'request-search-rebuild',
  'resolve-duplicate-candidate-create',
  'resolve-duplicate-candidate-match',
  'unarchive-party',
  'update-contact-point',
  'update-party',
  'update-party-official-identifier',
  'update-party-relationship',
] as const;

const endpointNames = [
  'acceptRetailEnrollmentEvidence',
  'addContactPoint',
  'addPartyOfficialIdentifier',
  'archiveParty',
  'confirmDuplicateParties',
  'correctPartyFact',
  'counterpartyCreate',
  'counterpartyCustomerOnboard',
  'counterpartyRoleAdd',
  'counterpartyRoleEnd',
  'createPartiesBulk',
  'createParty',
  'createPartyRelationship',
  'dismissDuplicateCandidate',
  'endContactPoint',
  'endPartyOfficialIdentifier',
  'endPartyRelationship',
  'markDuplicateCandidateNeedsEvidence',
  'matchParty',
  'onboardCounterpartyCustomersBulk',
  'replacePartyOfficialIdentifier',
  'requestSearchRebuild',
  'resolveDuplicateCandidateCreate',
  'resolveDuplicateCandidateMatch',
  'unarchiveParty',
  'updateContactPoint',
  'updateParty',
  'updatePartyOfficialIdentifier',
  'updatePartyRelationship',
] as const;

const makeAssertion = (
  audience = 'party-registry',
  options: { readonly delegated?: boolean; readonly expiresAt?: number; readonly tokenIssuer?: string } = {},
) =>
  Effect.gen(function* signPrincipalAssertions() {
    const snapshot = yield* partyCompositionSnapshot;
    const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('Ed25519'));
    const publicJwk = {
      ...(yield* Effect.promise(() => exportJWK(publicKey))),
      alg: 'EdDSA',
      kid: 'party-command-test',
      use: 'sig',
    };
    const tokenId = yield* nextUuid;
    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const subject =
      options.delegated === true
        ? { ...principal, authenticationNamespaceId: 'ontos.staff.better-auth.v1', authMethod: 'api_key' as const }
        : principal;
    const actorClaims =
      options.delegated === true
        ? {
            act: {
              appId: ultramodernApiMarker.appId,
              buildMarker: ultramodernApiMarker.buildMarker,
              principalId: 'a2000000-0000-4000-8000-000000000003',
            },
            ver: 3,
          }
        : { ver: 1 };
    const token = yield* Effect.promise(() =>
      new SignJWT({
        principal: subject,
        compositionRevision: snapshot.composition.revision,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ...actorClaims,
      })
        .setProtectedHeader({
          alg: 'EdDSA',
          kid: 'party-command-test',
          typ: 'JWT',
        })
        .setIssuer(options.tokenIssuer ?? issuer)
        .setAudience(audience)
        .setSubject(principal.principalId)
        .setIssuedAt(issuedAt)
        .setExpirationTime(options.expiresAt ?? issuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
        .setJti(tokenId)
        .sign(privateKey),
    );
    const otherPrincipal = { ...subject, principalId: yield* nextUuid };
    const otherTokenId = yield* nextUuid;
    const otherIssuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const otherToken = yield* Effect.promise(() =>
      new SignJWT({
        compositionRevision: snapshot.composition.revision,
        principal: otherPrincipal,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ...actorClaims,
      })
        .setProtectedHeader({
          alg: 'EdDSA',
          kid: 'party-command-test',
          typ: 'JWT',
        })
        .setIssuer(issuer)
        .setAudience(audience)
        .setSubject(otherPrincipal.principalId)
        .setIssuedAt(otherIssuedAt)
        .setExpirationTime(otherIssuedAt + GATEWAY_ASSERTION_TTL_SECONDS)
        .setJti(otherTokenId)
        .sign(privateKey),
    );
    return {
      environment: {
        ONTOS_GATEWAY_ISSUER: issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          keys: [publicJwk],
        }),
      },
      token,
      otherToken,
    };
  });

const nonPersistingRedemption: GatewayAssertionRedemption = {
  consume: () => Effect.void,
};

const ProblemTagSchema = Schema.Struct({ _tag: Schema.String });

const mounted = (
  harness: Effect.Success<ReturnType<typeof makeActionTestHarness>>,
  environment: Readonly<Record<string, string>>,
  readRuntime?: ReadRuntimeService,
  redemption: GatewayAssertionRedemption = nonPersistingRedemption,
  actionRuntime: ActionRuntimeService = harness.runtime,
  observedLogs?: string[],
) => {
  const resolvedReadRuntime = readRuntime ?? {
    runRead: () =>
      Effect.fail(
        new ReadHandlerNotFound({
          code: 'read_handler_not_found',
          reason: 'No fixture decision',
        }),
      ),
  };
  // Same API identity and production group: only unrelated read routes are omitted.
  const api = HttpApi.make('PartyRegistryApi')
    .add(partyRegistryApi.groups.partyCommands)
    .add(partyRegistryApi.groups.partyCommandRecovery)
    .add(partyRegistryApi.groups.partyMatchDecision);
  const readLayer = Layer.succeed(ReadRuntime, resolvedReadRuntime);
  const redemptionLayer = Layer.succeed(GatewayAssertionRedemptionService, redemption);
  const actionLayer = Layer.succeed(ActionRuntime, actionRuntime);
  const loggerLayer =
    observedLogs === undefined
      ? Layer.empty
      : Logger.layer([
          Logger.make((options) => {
            observedLogs.push(JSON.stringify(Logger.formatStructured.log(options)));
          }),
        ]);
  const handlers = Layer.mergeAll(
    partyRegistryCommandsLive,
    partyRegistryCommandRecoveryLive,
    partyMatchDecisionReadApiLive,
  ).pipe(
    Layer.provide(actionPrincipalVerifierTestLayer),
    Layer.provide(actionLayer),
    Layer.provide(readLayer),
    Layer.provide(redemptionLayer),
    Layer.provide(loggerLayer),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
  );
  return HttpRouter.toWebHandler(
    HttpApiBuilder.layer(api).pipe(
      Layer.provide(handlers),
      Layer.provideMerge(actionLayer),
      Layer.provideMerge(readLayer),
      Layer.provideMerge(redemptionLayer),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  );
};

const mountedOrganizationEngagement = (
  environment: Readonly<Record<string, string>>,
  actionRuntime: ActionRuntimeService,
) => {
  const api = HttpApi.make('PartyRegistryApi').add(partyRegistryApi.groups.organizationEngagementMutations);
  const actionLayer = Layer.succeed(ActionRuntime, actionRuntime);
  const redemptionLayer = Layer.succeed(GatewayAssertionRedemptionService, nonPersistingRedemption);
  const handlers = organizationEngagementMutationsLive.pipe(
    Layer.provide(actionPrincipalVerifierTestLayer),
    Layer.provide(actionLayer),
    Layer.provide(redemptionLayer),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(environment))),
  );
  return HttpRouter.toWebHandler(
    HttpApiBuilder.layer(api).pipe(
      Layer.provide(handlers),
      Layer.provideMerge(actionLayer),
      Layer.provideMerge(redemptionLayer),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  );
};

const mountApp = (
  harness: Effect.Success<ReturnType<typeof makeActionTestHarness>>,
  environment: Readonly<Record<string, string>>,
  readRuntime?: ReadRuntimeService,
  redemption: GatewayAssertionRedemption = nonPersistingRedemption,
  actionRuntime: ActionRuntimeService = harness.runtime,
  observedLogs?: string[],
) =>
  Effect.acquireRelease(
    Effect.sync(() => mounted(harness, environment, readRuntime, redemption, actionRuntime, observedLogs)),
    (app) => Effect.promise(() => app.dispose()).pipe(Effect.orDie),
  );

const makeSingleUseRedemption = (): GatewayAssertionRedemption => {
  const redeemed = new Set<string>();
  return {
    consume: ({ audience, issuer: assertionIssuer, jti }) =>
      Effect.suspend(() => {
        const key = `${assertionIssuer}\u0000${audience}\u0000${jti}`;
        if (redeemed.has(key)) {
          return Effect.fail(
            new GatewayAssertionReplayError({
              reason: 'The Bearer assertion is no longer usable',
            }),
          );
        }
        redeemed.add(key);
        return Effect.void;
      }),
  };
};

const emptyRequestContext = Context.makeUnsafe<unknown>(new Map());

const handle = (app: ReturnType<typeof mounted>, request: Request) =>
  Effect.promise(() => app.handler(request, emptyRequestContext));

const forEachSequential = <Item, E, R>(items: Iterable<Item>, run: (item: Item) => Effect.Effect<void, E, R>) =>
  Effect.forEach(items, run, { discard: true });

const recoveryRequest = (invocationId: string, token?: string) => {
  const headers = new Headers({
    'content-type': 'application/json',
    'x-correlation-id': 'party-recovery-test',
  });
  if (token !== undefined) {
    headers.set('authorization', `Bearer ${token}`);
  }
  return new Request('https://party.ontos.test/party-registry/action-commits/resolve', {
    body: JSON.stringify({ invocationId }),
    headers,
    method: 'POST',
  });
};

const [NotStartedCommitResolution] = ResolvePartyCommandCommitResultSchema.members;
const notStartedResolution = NotStartedCommitResolution.make({ retryCommand: true, state: 'NOT_STARTED' });

const expectCommitResolution = Effect.fn('Test.expectCommitResolution')(function* expectCommitResolution(
  app: ReturnType<typeof mounted>,
  invocationId: string,
  token: string,
  state: 'RUNNING' | 'COMMITTED',
) {
  const resolution = yield* handle(app, recoveryRequest(invocationId, token));
  expect(resolution.status).toBe(200);
  const resolutionBody = yield* Schema.decodeUnknownEffect(ResolvePartyCommandCommitResultSchema)(
    yield* Effect.promise(() => resolution.json()),
  );
  // Decoding through the result schema already proves the PartyCommandCommitResolution member.
  expect(resolutionBody).toMatchObject({
    invocationId,
    state,
    retryCommand: false,
  });
  expect(
    Object.keys(resolutionBody)
      .filter((key) => key !== 'createResult')
      .toSorted(),
  ).toEqual(['_tag', 'invocationId', 'retryCommand', 'state']);
  return resolutionBody;
});

const decisionRequest = (
  actionInvocationId: string,
  token?: string,
  extraHeaders: Readonly<Record<string, string>> = {},
) => {
  const headers = new Headers({
    'content-type': 'application/json',
    'x-correlation-id': 'decision-recovery-test',
    ...extraHeaders,
  });
  if (token !== undefined) {
    headers.set('authorization', `Bearer ${token}`);
  }
  return new Request('https://party.ontos.test/reads/party-match-decision', {
    body: JSON.stringify({ actionInvocationId }),
    headers,
    method: 'POST',
  });
};

const commandRequest = (
  slug: string,
  payload: CommandTestPayload,
  token?: string,
  extraHeaders: Readonly<Record<string, string>> = {},
) => {
  const headers = new Headers({
    'content-type': 'application/json',
    'x-correlation-id': 'party-command-test',
    ...extraHeaders,
  });
  if (token !== undefined) {
    headers.set('authorization', `Bearer ${token}`);
  }
  return new Request(`https://party.ontos.test/party-registry/actions/${slug}`, {
    body: JSON.stringify(payload),
    headers,
    method: 'POST',
  });
};

const engagementRequest = (path: string, payload: EngagementTestPayload, token: string) => {
  const body = JSON.stringify(payload);
  return Effect.gen(function* makeEngagementRequest() {
    const idempotencyId = yield* nextUuid;
    const correlationId = yield* nextUuid;
    return new Request(`https://party.ontos.test${path}`, {
      body,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': `engagement-${idempotencyId}`,
        'x-correlation-id': `engagement-${correlationId}`,
      },
      method: 'POST',
    });
  });
};

/**
 * The three declared refusals the archive command must keep apart on the wire. They capture nothing
 * from a test, so they live here and one bound service reads the case under test from a slot.
 */
const notFoundTransition = () => Effect.succeed({ _tag: 'not_found' as const });
const unavailableTransition = () =>
  Effect.fail(
    new PartyPersistenceUnavailable({
      code: 'party_persistence_unavailable',
      reason: 'private database diagnostic',
    }),
  );
const defectTransition = () => Effect.die('private unexpected diagnostic');
const failureCases = [
  { status: 404, tag: 'PartyCommandNotFoundProblem', transition: notFoundTransition },
  { status: 503, tag: 'PartyCommandUnavailableProblem', transition: unavailableTransition },
  { status: 500, tag: 'PartyCommandInternalProblem', transition: defectTransition },
];

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'every registered command is mounted and rejects missing structural input or authentication before the lifecycle',
    () =>
      Effect.gen(function* rejectInvalidMountedCommands() {
        const assertion = yield* makeAssertion();
        const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
        const app = yield* mountApp(harness, assertion.environment);

        expect(Object.keys(partyRegistryApi.groups.partyCommands.endpoints).toSorted()).toEqual(
          [...endpointNames].toSorted(),
        );
        expect(
          Object.values(partyRegistryApi.groups.partyCommands.endpoints)
            .map((endpoint) => endpoint.path)
            .toSorted(),
        ).toEqual(actionSlugs.map((slug) => `/party-registry/actions/${slug}`).toSorted());
        yield* forEachSequential(Object.values(partyRegistryApi.groups.partyCommands.endpoints), (endpoint) =>
          Effect.gen(function* rejectInvalidEndpointRequest() {
            const response = yield* handle(
              app,
              new Request(`https://party.ontos.test${endpoint.path}`, {
                method: 'POST',
                body: '{}',
                headers: {
                  'content-type': 'application/json',
                  'x-correlation-id': 'mounted-command-test',
                },
              }),
            );
            expect(response.status === 400 || response.status === 401).toBe(true);
            if (!(response.status === 400 || response.status === 401)) {
              throw new Error(`${endpoint.path}: ${response.status}`);
            }
            expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
            const body = yield* Effect.promise(() => response.json());
            expect(
              Predicate.isTagged(
                body,
                response.status === 400 ? 'PartyCommandInvalidRequestProblem' : 'PartyCommandAuthenticationProblem',
              ),
            ).toBe(true);
            expect(body.status).toBe(response.status);
          }),
        );
        const malformed = yield* handle(
          app,
          new Request('https://party.ontos.test/party-registry/actions/archive-party', {
            body: '{not-json',
            headers: {
              'content-type': 'application/json',
              'x-correlation-id': 'malformed-test',
            },
            method: 'POST',
          }),
        );
        expect(malformed.status).toBe(400);
        expect(malformed.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
        const malformedBody = yield* Effect.promise(() => malformed.json());
        expect(Predicate.isTagged(malformedBody, 'PartyCommandInvalidRequestProblem')).toBe(true);
        expect(harness.snapshot().invocations.length).toBe(0);
      }),
  );

  suite.effect('obsolete verification keys are rejected before an Action invocation is created', () =>
    Effect.gen(function* rejectObsoleteVerificationKeys() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      const app = yield* mountApp(harness, assertion.environment);
      const response = yield* handle(
        app,
        commandRequest('add-contact-point', legacyContactPayload, assertion.token, {
          'idempotency-key': 'obsolete-verification-key',
        }),
      );
      expect(response.status).toBe(400);
      expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
      const body = yield* Effect.promise(() => response.json());
      expect(Predicate.isTagged(body, 'PartyCommandInvalidRequestProblem')).toBe(true);
      expect(harness.snapshot().invocations.length).toBe(0);
    }),
  );

  suite.effect(
    'missing, malformed, expired, tampered, wrong-audience, and wrong-issuer assertions are challenged without creating invocations',
    () =>
      Effect.gen(function* rejectInvalidAssertions() {
        const expired = yield* makeAssertion('party-registry', {
          expiresAt: 1,
        });
        const wrongAudience = yield* makeAssertion('contacts');
        const wrongIssuer = yield* makeAssertion('party-registry', {
          tokenIssuer: 'https://untrusted-shell.ontos.test',
        });
        const valid = yield* makeAssertion();
        const signatureStart = valid.token.lastIndexOf('.') + 1;
        const signatureFirstCharacter = valid.token.at(signatureStart);
        expect(signatureFirstCharacter).not.toBe(undefined);
        const tampered = `${valid.token.slice(0, signatureStart)}${signatureFirstCharacter === 'A' ? 'B' : 'A'}${valid.token.slice(signatureStart + 1)}`;
        const cases = [
          { assertion: valid, token: undefined },
          { assertion: valid, token: 'not-a-jwt' },
          { assertion: expired, token: expired.token },
          { assertion: valid, token: tampered },
          { assertion: wrongAudience, token: wrongAudience.token },
          { assertion: wrongIssuer, token: wrongIssuer.token },
        ];
        yield* forEachSequential(cases, ({ assertion, token }) =>
          Effect.gen(function* rejectInvalidAssertionCase() {
            const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
            const app = yield* mountApp(harness, assertion.environment);
            const response = yield* handle(
              app,
              commandRequest('request-search-rebuild', {}, token, {
                'idempotency-key': 'authentication-test',
              }),
            );
            expect(response.status).toBe(401);
            expect(response.headers.get('www-authenticate')).toBe('Bearer');
            expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
            const body = yield* Effect.promise(() => response.json());
            expect(Predicate.isTagged(body, 'PartyCommandAuthenticationProblem')).toBe(true);
            expect(body.status).toBe(401);
            expect(
              (yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body)).includes(assertion.token),
            ).toBe(false);
            expect(harness.snapshot().invocations.length).toBe(0);
          }),
        );
      }),
  );

  suite.effect('missing and malformed verification configuration are retryable and never reach the lifecycle', () =>
    Effect.gen(function* rejectInvalidVerificationConfiguration() {
      const assertion = yield* makeAssertion();
      yield* forEachSequential(
        [
          {},
          {
            ...assertion.environment,
            ONTOS_GATEWAY_ISSUER: 'not-an-absolute-http-url',
          },
          { ...assertion.environment, ONTOS_GATEWAY_PUBLIC_JWKS: '{malformed' },
        ],
        (environment) =>
          Effect.gen(function* rejectInvalidConfigurationCase() {
            const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
            const app = yield* mountApp(harness, environment);
            const response = yield* handle(
              app,
              commandRequest('request-search-rebuild', {}, assertion.token, {
                'idempotency-key': 'configuration-test',
              }),
            );
            expect(response.status).toBe(503);
            expect(response.headers.get('www-authenticate')).toBe(null);
            expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
            const body = yield* Effect.promise(() => response.json());
            expect(Predicate.isTagged(body, 'PartyCommandUnavailableProblem')).toBe(true);
            expect(body.retryable).toBe(true);
            expect(harness.snapshot().invocations.length).toBe(0);
          }),
      );
    }),
  );

  suite.effect('redemption storage outages return safe retryable problems before Action and Read lifecycles', () =>
    Effect.gen(function* reportRedemptionOutages() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      const { readRuntime, readCount } = makeMissingDecisionReadRuntime();
      const app = yield* mountApp(harness, assertion.environment, readRuntime, {
        consume: () =>
          Effect.fail(
            new GatewayAssertionRedemptionUnavailableError({
              reason: 'private redemption storage diagnostic',
            }),
          ),
      });
      const before = harness.snapshot();
      yield* forEachSequential(
        [
          {
            request: commandRequest('request-search-rebuild', {}, assertion.token, {
              'idempotency-key': 'redemption-unavailable',
            }),
            tag: 'PartyCommandUnavailableProblem',
          },
          {
            request: decisionRequest(yield* nextUuid, assertion.token),
            tag: 'PartyMatchDecisionUnavailableProblem',
          },
        ],
        ({ request, tag }) =>
          Effect.gen(function* reportRedemptionOutageCase() {
            const response = yield* handle(app, request);
            expect(response.status).toBe(503);
            expect(response.headers.get('www-authenticate')).toBe(null);
            expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
            const body = yield* Effect.promise(() => response.json());
            expect(Predicate.isTagged(body, tag)).toBe(true);
            expect(body.status).toBe(503);
            expect(body.retryable).toBe(true);
            const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body);
            expect(encoded.includes('private redemption')).toBe(false);
            expect(encoded.includes(assertion.token)).toBe(false);
            expect(encoded.includes(principal.principalId)).toBe(false);
            expect(encoded.includes(principal.tenantId)).toBe(false);
            expect(readCount()).toBe(0);
            expect(harness.snapshot()).toEqual(before);
          }),
      );
    }),
  );

  suite.effect('generated governed reads authenticate through the shared adapter before starting ReadRuntime', () =>
    Effect.gen(function* authenticateGovernedReads() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      let reads = 0;
      const receivedPrincipals: unknown[] = [];
      const readRuntime: ReadRuntimeService = {
        runRead: (input) =>
          Effect.sync(() => {
            reads += 1;
            receivedPrincipals.push(input.principal);
          }).pipe(
            Effect.andThen(
              Effect.fail(
                new ReadHandlerNotFound({
                  code: 'read_handler_not_found',
                  reason: 'No fixture decision',
                }),
              ),
            ),
          ),
      };
      const app = yield* mountApp(harness, assertion.environment, readRuntime);
      yield* forEachSequential([undefined, 'not-a-jwt'], (token) =>
        Effect.gen(function* rejectMissingGovernedCredentials() {
          const response = yield* handle(app, decisionRequest(yield* nextUuid, token));
          expect(response.status).toBe(401);
          expect(response.headers.get('www-authenticate')).toBe('Bearer');
          expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
          const body = yield* Effect.promise(() => response.json());
          expect(Schema.is(Schema.TaggedStruct('PartyMatchDecisionAuthenticationProblem', {}))(body)).toBe(true);
          expect(reads).toBe(0);
        }),
      );
      const missingCorrelation = yield* handle(
        app,
        decisionRequest(yield* nextUuid, assertion.token, {
          'x-correlation-id': '',
        }),
      );
      expect(missingCorrelation.status).toBe(400);
      expect(reads).toBe(0);
      const valid = yield* handle(app, decisionRequest(yield* nextUuid, assertion.token));
      expect(valid.status).toBe(404);
      expect(reads).toBe(1);
      expect(receivedPrincipals).toEqual([principal]);

      const unavailableApp = yield* mountApp(harness, {}, readRuntime);
      const unavailable = yield* handle(unavailableApp, decisionRequest(yield* nextUuid, assertion.otherToken));
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get('www-authenticate')).toBe(null);
      const body = yield* Effect.promise(() => unavailable.json());
      expect(Schema.is(Schema.TaggedStruct('PartyMatchDecisionUnavailableProblem', {}))(body)).toBe(true);
      expect(body.retryable).toBe(true);
      expect(reads).toBe(1);
    }),
  );

  suite.effect('the complete generated governed Read seam maps every Core failure to its declared HTTP problem', () =>
    Effect.gen(function* mapEveryGovernedReadFailure() {
      const assertion = yield* makeAssertion();
      const reason = 'private governed Read diagnostic';
      const initialFailure = new ModuleStateCheckUnavailableError({
        code: 'module_state_check_unavailable',
        reason,
      });
      const cases: readonly [ReadCoreError, number, string][] = [
        [initialFailure, 503, 'PartyMatchDecisionUnavailableProblem'],
        [
          new ModuleStateDeniedError({ code: 'module_state_denied', reason }),
          403,
          'PartyMatchDecisionForbiddenProblem',
        ],
        [
          new OperationAuthenticationRequired({
            code: 'operation_authentication_required',
            reason,
          }),
          401,
          'PartyMatchDecisionAuthenticationProblem',
        ],
        [
          new OperationContextDenied({
            code: 'operation_context_denied',
            reason,
          }),
          403,
          'PartyMatchDecisionForbiddenProblem',
        ],
        [
          new OperationContextInvalid({
            code: 'operation_context_invalid',
            reason,
          }),
          403,
          'PartyMatchDecisionForbiddenProblem',
        ],
        [
          new OperationContextUnavailable({
            code: 'operation_context_unavailable',
            reason,
          }),
          503,
          'PartyMatchDecisionUnavailableProblem',
        ],
        [
          new ReadEvidencePersistenceError({
            code: 'read_evidence_persistence_failed',
            reason,
          }),
          503,
          'PartyMatchDecisionUnavailableProblem',
        ],
        [
          new ReadEvidenceValidationError({
            code: 'read_evidence_invalid',
            reason,
          }),
          500,
          'PartyMatchDecisionInternalProblem',
        ],
        [
          new ReadHandlerExecutionError({
            code: 'read_handler_execution_failed',
            reason,
          }),
          500,
          'PartyMatchDecisionInternalProblem',
        ],
        [new ReadHandlerNotFound({ code: 'read_handler_not_found', reason }), 404, 'PartyMatchDecisionNotFoundProblem'],
        [
          new ReadHandlerUnavailable({
            code: 'read_handler_unavailable',
            reason,
          }),
          503,
          'PartyMatchDecisionUnavailableProblem',
        ],
        [new ReadInputValidationError({ code: 'read_input_invalid', reason }), 400, 'PartyMatchDecisionInvalidProblem'],
        [
          new ReadPermissionDenied({ code: 'read_permission_denied', reason }),
          403,
          'PartyMatchDecisionForbiddenProblem',
        ],
        [
          new ReadPermissionUnavailable({
            code: 'read_permission_unavailable',
            reason,
          }),
          503,
          'PartyMatchDecisionUnavailableProblem',
        ],
        [
          new ReadPolicyDenied({
            code: 'read_policy_denied',
            httpStatus: 409,
            policyReasonCode: 'policy_conflict',
            reason,
          }),
          409,
          'PartyMatchDecisionPolicyConflictProblem',
        ],
        [
          new ReadPolicyDenied({
            code: 'read_policy_denied',
            httpStatus: 422,
            policyReasonCode: 'policy_ineligible',
            reason,
          }),
          422,
          'PartyMatchDecisionPolicyProblem',
        ],
        [
          new ReadPolicyEvaluationError({
            code: 'read_policy_evaluation_failed',
            reason,
          }),
          503,
          'PartyMatchDecisionUnavailableProblem',
        ],
        [
          new ReadResultValidationError({
            code: 'read_result_invalid',
            reason,
          }),
          500,
          'PartyMatchDecisionInternalProblem',
        ],
      ];
      let failure: ReadCoreError = initialFailure;
      let reads = 0;
      const readRuntime: ReadRuntimeService = {
        runRead: () => {
          reads += 1;
          return Effect.fail(failure);
        },
      };
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      const app = yield* mountApp(harness, assertion.environment, readRuntime);
      yield* forEachSequential(cases, ([nextFailure, expectedStatus, expectedTag]) =>
        Effect.gen(function* verifyGovernedReadFailure() {
          failure = nextFailure;
          const response = yield* handle(app, decisionRequest(yield* nextUuid, assertion.token));
          expect(response.status, nextFailure.code).toBe(expectedStatus);
          expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
          expect(response.headers.get('www-authenticate')).toBe(expectedStatus === 401 ? 'Bearer' : null);
          const body = yield* Effect.promise(() => response.json());
          expect(Schema.is(Schema.TaggedStruct(expectedTag, {}))(body), nextFailure.code).toBe(true);
          expect(body.status, nextFailure.code).toBe(expectedStatus);
          expect(
            (yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body)).includes(reason),
            nextFailure.code,
          ).toBe(false);
          if (expectedStatus === 503) {
            expect(body.retryable, nextFailure.code).toBe(true);
          }
        }),
      );
      expect(reads).toBe(cases.length);
    }),
  );

  suite.effect('the generated governed Read seam sanitizes unexpected runtime defects', () =>
    Effect.gen(function* sanitizeGovernedReadDefect() {
      const assertion = yield* makeAssertion();
      const readRuntime: ReadRuntimeService = {
        runRead: () => Effect.die('private governed Read defect'),
      };
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      const app = yield* mountApp(harness, assertion.environment, readRuntime);
      const response = yield* handle(app, decisionRequest(yield* nextUuid, assertion.token));
      expect(response.status).toBe(500);
      expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
      const body = yield* Effect.promise(() => response.json());
      expect(Schema.is(Schema.TaggedStruct('PartyMatchDecisionInternalProblem', {}))(body)).toBe(true);
      expect(body.status).toBe(500);
      expect((yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body)).includes('private')).toBe(false);
    }),
  );

  suite.effect('replayed assertions are challenged before a second Action or generated Read lifecycle', () =>
    Effect.gen(function* rejectAssertionReplays() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      const { readRuntime, readCount } = makeMissingDecisionReadRuntime();
      const app = yield* mountApp(harness, assertion.environment, readRuntime, makeSingleUseRedemption());
      const firstAction = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'first-redemption',
        }),
      );
      expect(firstAction.status).not.toBe(401);
      expect(harness.snapshot().invocations.length).toBe(1);
      const replayedAction = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'second-redemption',
        }),
      );
      expect(replayedAction.status).toBe(401);
      expect(replayedAction.headers.get('www-authenticate')).toBe('Bearer');
      expect(replayedAction.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
      expect(harness.snapshot().invocations.length).toBe(1);
      const actionAssertionReadReplay = yield* handle(app, decisionRequest(yield* nextUuid, assertion.token));
      expect(actionAssertionReadReplay.status).toBe(401);
      expect(actionAssertionReadReplay.headers.get('www-authenticate')).toBe('Bearer');
      expect(readCount()).toBe(0);
      const firstRead = yield* handle(app, decisionRequest(yield* nextUuid, assertion.otherToken));
      expect(firstRead.status).toBe(404);
      expect(readCount()).toBe(1);
      const replayedRead = yield* handle(app, decisionRequest(yield* nextUuid, assertion.otherToken));
      expect(replayedRead.status).toBe(401);
      expect(replayedRead.headers.get('www-authenticate')).toBe('Bearer');
      expect(replayedRead.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
      expect(readCount()).toBe(1);
    }),
  );

  suite.effect('correlation and idempotency are mandatory before the Core Action lifecycle', () =>
    Effect.gen(function* validateActionTransport() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      let runtimeCalls = 0;
      const observingRuntime: ActionRuntimeService = {
        resolveActionCommit: harness.runtime.resolveActionCommit,
        resolveActionExecution: harness.runtime.resolveActionExecution,
        runAction: (input) => {
          runtimeCalls += 1;
          return harness.runtime.runAction(input);
        },
      };
      const app = yield* mountApp(harness, assertion.environment, undefined, nonPersistingRedemption, observingRuntime);
      const missingKey = yield* handle(app, commandRequest('request-search-rebuild', {}, assertion.token));
      expect(missingKey.status).toBe(428);
      const missingKeyBody = yield* Effect.promise(() => missingKey.json());
      expect(Schema.is(Schema.TaggedStruct('PartyCommandPreconditionRequiredProblem', {}))(missingKeyBody)).toBe(true);
      expect(runtimeCalls).toBe(1);
      const missingCorrelation = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'correlation-test',
          'x-correlation-id': '',
        }),
      );
      expect(missingCorrelation.status).toBe(400);
      const missingCorrelationBody = yield* Effect.promise(() => missingCorrelation.json());
      expect(Schema.is(Schema.TaggedStruct('PartyCommandInvalidRequestProblem', {}))(missingCorrelationBody)).toBe(
        true,
      );
      expect(runtimeCalls).toBe(1);
      const oversizedCorrelation = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'oversized-correlation-test',
          'x-correlation-id': 'x'.repeat(201),
        }),
      );
      expect(oversizedCorrelation.status).toBe(400);
      yield* Schema.decodeUnknownEffect(PartyCommandInvalidRequestProblemSchema)(
        yield* Effect.promise(() => oversizedCorrelation.json()),
      );
      expect(runtimeCalls).toBe(1);
      expect(harness.snapshot().invocations.length).toBe(0);
    }),
  );

  suite.effect('the governed runner passes safe transport metadata through one complete Action execution', () =>
    Effect.gen(function* preserveSafeActionTransport() {
      const assertion = yield* makeAssertion();
      const correlationId = 'x'.repeat(200);
      const harness = yield* makePartyActionTestHarness({
        access: 'allowed',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
      });
      const app = yield* mountApp(harness, assertion.environment);
      const response = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'transport-test',
          'x-correlation-id': correlationId,
          'x-trace-id': 'trace-transport-test',
        }),
      );
      expect(response.status).toBe(200);
      const snapshot = harness.snapshot();
      expect(snapshot.invocations.length).toBe(1);
      expect(snapshot.committed.length).toBe(1);
      expect(snapshot.transactionCount).toBe(1);
      expect(snapshot.committed[0]?.transport).toEqual({
        correlationId,
        idempotencyKey: 'transport-test',
        traceId: 'trace-transport-test',
      });
      expect(snapshot.committed[0]?.principal).toEqual(principal);
      expect(snapshot.committed[0]?.actionKey).toBe('party.registry.request-search-rebuild');
    }),
  );

  suite.effect('an unapproved receiving release retains only receipt history without command work', () =>
    Effect.gen(function* refuseDifferentReceivingRelease() {
      const assertion = yield* makeAssertion();
      const owner = yield* partyOwnerComposition;
      const harness = yield* makeActionTestHarness({
        access: 'allowed',
        applicationComposition: owner.applicationComposition,
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        expectedDeployment: { ...owner.expectedDeployment, buildMarker: 'unapproved-party-build' },
        ownerRegistration: owner.ownerRegistration,
      });
      const app = yield* mountApp(harness, assertion.environment);
      const response = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'unapproved-receiving-release',
          'x-correlation-id': 'unapproved-receiving-release',
        }),
      );
      expect(response.status).toBe(503);
      expect(harness.snapshot().transactionCount).toBe(0);
      expect(harness.snapshot().invocations).toHaveLength(1);
      expect(harness.snapshot().invocations[0]).toMatchObject({
        actionKey: 'party.registry.request-search-rebuild',
        completedAt: null,
        idempotencyKey: 'unapproved-receiving-release',
        principalId: principal.principalId,
        status: 'received',
        tenantId: principal.tenantId,
      });
      expect(harness.snapshot().committed).toEqual([]);
    }),
  );

  suite.effect('a decoded relationship timestamp reaches the Action runtime exactly once', () =>
    Effect.gen(function* decodeRelationshipTimestampOnce() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      const failure = new ActionPayloadValidationError({
        code: 'action_payload_invalid',
        reason: 'runtime observation fixture',
      });
      let runtimeCalls = 0;
      const actionRuntime: ActionRuntimeService = {
        resolveActionCommit: harness.runtime.resolveActionCommit,
        resolveActionExecution: harness.runtime.resolveActionExecution,
        runAction: () => {
          runtimeCalls += 1;
          return Effect.fail(failure);
        },
      };
      const app = yield* mountApp(harness, assertion.environment, undefined, nonPersistingRedemption, actionRuntime);
      const response = yield* handle(
        app,
        commandRequest('create-party-relationship', relationshipPayload, assertion.token, {
          'idempotency-key': 'relationship-timestamp-test',
        }),
      );
      expect(response.status).toBe(400);
      const body = yield* Effect.promise(() => response.json());
      expect(Predicate.isTagged(body, 'PartyCommandInvalidRequestProblem')).toBe(true);
      expect(runtimeCalls).toBe(1);
    }),
  );

  suite.effect('an unexpected runtime defect is sanitized by the governed outer HTTP seam', () =>
    Effect.gen(function* sanitizeActionRuntimeDefect() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      const defectiveRuntime: ActionRuntimeService = {
        resolveActionCommit: () => Effect.die('private resolution defect'),
        resolveActionExecution: () => Effect.die('private resolution defect'),
        runAction: () => Effect.die('private governed runner defect'),
      };
      const observedLogs: string[] = [];
      const app = yield* mountApp(
        harness,
        assertion.environment,
        undefined,
        nonPersistingRedemption,
        defectiveRuntime,
        observedLogs,
      );
      const response = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'runner-defect-test',
        }),
      );
      expect(response.status).toBe(500);
      const body = yield* Effect.promise(() => response.json());
      expect(Predicate.isTagged(body, 'PartyCommandInternalProblem')).toBe(true);
      expect(body.status).toBe(500);
      expect(
        (yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body)).includes(
          'private governed runner defect',
        ),
      ).toBe(false);
      expect(harness.snapshot().invocations.length).toBe(0);
      expect(observedLogs.length).toBe(1);
      const [entry] = observedLogs;
      assert.isOk(entry);
      expect(entry).toMatch(/Unexpected governed Action HTTP defect/u);
      expect(entry).toMatch(/private governed runner defect/u);
      expect(entry).toMatch(/party\.registry\.request-search-rebuild/u);
      expect(entry).toMatch(/party-command-test/u);
      expect(entry).not.toMatch(new RegExp(assertion.token, 'u'));
      expect(entry).not.toMatch(/runner-defect-test/u);
    }),
  );

  suite.effect('the endpoint-owned mapper preserves representative Core failure semantics', () =>
    Effect.gen(function* mapRepresentativeActionFailures() {
      const assertion = yield* makeAssertion();
      const initialFailure = new ActionPayloadValidationError({
        code: 'action_payload_invalid',
        reason: 'invalid payload fixture',
      });
      const cases: readonly [failure: ActionCoreError, status: number, tag: string][] = [
        [initialFailure, 400, 'PartyCommandInvalidRequestProblem'],
        [
          new ActionPermissionDenied({
            code: 'action_permission_denied',
            reason: 'permission denied fixture',
            reasons: ['deny.workload_unbound'],
          }),
          403,
          'PartyCommandForbiddenProblem',
        ],
        [
          new ActionPermissionCheckError({
            code: 'action_permission_check_failed',
            reason: 'permission unavailable fixture',
          }),
          503,
          'PartyCommandUnavailableProblem',
        ],
        [
          new ModuleStateDeniedError({
            code: 'module_state_denied',
            reason: 'module denied fixture',
          }),
          403,
          'PartyCommandForbiddenProblem',
        ],
        [
          new ModuleStateCheckUnavailableError({
            code: 'module_state_check_unavailable',
            reason: 'module unavailable fixture',
          }),
          503,
          'PartyCommandUnavailableProblem',
        ],
        [
          new ActionIdempotencyKeyRequired({
            code: 'action_idempotency_key_required',
            reason: 'idempotency fixture',
          }),
          428,
          'PartyCommandPreconditionRequiredProblem',
        ],
        [
          new ActionRequestHashConflict({
            code: 'action_request_hash_conflict',
            reason: 'conflict fixture',
          }),
          409,
          'PartyCommandConflictProblem',
        ],
        [
          new ActionInvocationNotFound({
            code: 'action_invocation_not_found',
            reason: 'not-found fixture',
          }),
          404,
          'PartyCommandNotFoundProblem',
        ],
        [
          new ActionInvocationPersistenceError({
            code: 'action_invocation_persistence_failed',
            reason: 'persistence fixture',
          }),
          503,
          'PartyCommandUnavailableProblem',
        ],
        [
          new ActionPolicyDenied({
            code: 'action_policy_denied',
            policyReasonCode: 'fixture_ineligible',
            reason: 'policy denial fixture',
          }),
          422,
          'PartyCommandUnprocessableProblem',
        ],
        [
          new ActionPolicyEvaluationError({
            code: 'action_policy_evaluation_failed',
            reason: 'policy evaluation fixture',
          }),
          503,
          'PartyCommandUnavailableProblem',
        ],
        [
          new ActionHandlerExecutionError({
            code: 'action_handler_execution_failed',
            reason: 'handler failure fixture',
          }),
          500,
          'PartyCommandInternalProblem',
        ],
      ];

      let failure: ActionCoreError = initialFailure;
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      const failingRuntime: ActionRuntimeService = {
        resolveActionCommit: harness.runtime.resolveActionCommit,
        resolveActionExecution: harness.runtime.resolveActionExecution,
        runAction: () => Effect.fail(failure),
      };
      const app = yield* mountApp(harness, assertion.environment, undefined, nonPersistingRedemption, failingRuntime);
      yield* forEachSequential(cases, ([nextFailure, expectedStatus, expectedTag]) =>
        Effect.gen(function* verifyActionFailureMapping() {
          failure = nextFailure;
          const response = yield* handle(
            app,
            commandRequest('request-search-rebuild', {}, assertion.token, {
              'idempotency-key': `mapping-${nextFailure.code}`,
            }),
          );
          expect(response.status, nextFailure.code).toBe(expectedStatus);
          const body = yield* Effect.promise(() => response.json());
          expect(Predicate.isTagged(body, expectedTag), nextFailure.code).toBe(true);
          if (Schema.is(ActionPermissionDenied)(nextFailure)) {
            expect(body).toMatchObject({ reasons: nextFailure.reasons });
          }
        }),
      );
    }),
  );

  suite.effect('endpoint-local mappings keep declared not-found capability distinct over HTTP', () =>
    Effect.gen(function* preserveEndpointNotFoundCapabilities() {
      const assertion = yield* makeAssertion();
      const failure = new ActionInvocationNotFound({
        code: 'action_invocation_not_found',
        reason: 'endpoint capability fixture',
      });
      const actionRuntime: ActionRuntimeService = {
        resolveActionCommit: () => Effect.die('commit recovery is outside the fixture'),
        resolveActionExecution: () => Effect.die('commit recovery is outside the fixture'),
        runAction: () => Effect.fail(failure),
      };
      const app = yield* Effect.acquireRelease(
        Effect.sync(() => mountedOrganizationEngagement(assertion.environment, actionRuntime)),
        (resource) => Effect.promise(() => resource.dispose()).pipe(Effect.orDie),
      );
      const profileRef = {
        moduleId: 'party.registry',
        resourceId: yield* nextUuid,
        resourceType: 'party.registry.organization-engagement-profile',
        tenantId: principal.tenantId,
      } as const;
      const attachResponse = yield* handle(
        app,
        yield* engagementRequest('/contacts/engagement/organizations/attach', { partyRef }, assertion.token),
      );
      expect(attachResponse.status).toBe(500);
      const attachBody = yield* Schema.decodeUnknownEffect(ProblemTagSchema)(
        yield* Effect.promise(() => attachResponse.json()),
      );
      expect(Predicate.isTagged(attachBody, 'ContactsInternalProblem')).toBe(true);
      const archiveResponse = yield* handle(
        app,
        yield* engagementRequest('/contacts/engagement/organizations/archive', { profileRef }, assertion.otherToken),
      );
      expect(archiveResponse.status).toBe(404);
      const archiveBody = yield* Schema.decodeUnknownEffect(ProblemTagSchema)(
        yield* Effect.promise(() => archiveResponse.json()),
      );
      expect(Predicate.isTagged(archiveBody, 'ContactsNotFoundProblem')).toBe(true);
    }),
  );

  suite.effect('real Core permission denial is a durable 403 and does not execute the command', () =>
    Effect.gen(function* persistPermissionDenial() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({
        access: 'denied',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
      });
      const app = yield* mountApp(harness, assertion.environment);

      const response = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'permission-test',
        }),
      );
      expect(response.status).toBe(403);
      const body = yield* Effect.promise(() => response.json());
      expect(Predicate.isTagged(body, 'PartyCommandForbiddenProblem')).toBe(true);
      expect(harness.snapshot().invocations.length).toBe(1);
      expect(harness.snapshot().permissionDenials.length).toBe(1);
    }),
  );

  suite.effect('the real handler translates domain conflicts and rolls back without successful evidence', () =>
    Effect.gen(function* rollBackDomainConflict() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({
        access: 'allowed',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
        services: [
          bindActionTestServices(archivePartyAction, {
            transition: () =>
              Effect.succeed({
                _tag: 'conflict' as const,
                value: archivedParty,
              }),
          }),
        ],
      });
      const app = yield* mountApp(harness, assertion.environment);

      const response = yield* handle(
        app,
        commandRequest('archive-party', archivePayload, assertion.token, {
          'idempotency-key': 'conflict-test',
        }),
      );
      expect(response.status).toBe(409);
      const body = yield* Effect.promise(() => response.json());
      expect(Predicate.isTagged(body, 'PartyCommandConflictProblem')).toBe(true);
      expect(body.code).toBe('party_lifecycle_conflict');
      expect(harness.snapshot().invocations.length).toBe(1);
      expect(harness.snapshot().committed.length).toBe(0);
    }),
  );

  suite.effect('alias conflicts preserve only safe canonical recovery metadata', () =>
    Effect.gen(function* preserveSafeAliasRecoveryMetadata() {
      const assertion = yield* makeAssertion();
      const canonicalPartyRef = {
        ...partyRef,
        resourceId: 'a4000000-0000-4000-8000-000000000002',
      };
      const harness = yield* makePartyActionTestHarness({
        access: 'allowed',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
        services: [
          bindActionTestServices(archivePartyAction, {
            transition: () =>
              Effect.fail(
                new PartyAliasWriteRejected({
                  aliasPartyRef: partyRef,
                  canonicalPartyRef,
                  code: 'party_alias_write_rejected',
                  reason: 'Private diagnostic must never leave the owner boundary',
                }),
              ),
          }),
        ],
      });
      const app = yield* mountApp(harness, assertion.environment);

      const response = yield* handle(
        app,
        commandRequest('archive-party', archivePayload, assertion.token, {
          'idempotency-key': 'alias-test',
        }),
      );
      expect(response.status).toBe(409);
      const body = yield* Effect.promise(() => response.json());
      expect(Predicate.isTagged(body, 'PartyCommandAliasWriteRejectedProblem')).toBe(true);
      expect(body.aliasPartyRef).toEqual(partyRef);
      expect(body.canonicalPartyRef).toEqual(canonicalPartyRef);
      expect(
        (yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body)).includes('Private diagnostic'),
      ).toBe(false);
      expect(harness.snapshot().committed.length).toBe(0);
    }),
  );

  suite.effect('committed request replay returns the saved reply and does not execute or emit twice', () =>
    Effect.gen(function* replayCommittedCommand() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({
        access: 'allowed',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
      });
      const app = yield* mountApp(harness, assertion.environment);

      const first = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'replay-test',
        }),
      );
      expect(first.status).toBe(200);
      const result = yield* Effect.promise(() => first.json());
      expect(result.status).toBe('QUEUED');
      const { committed } = harness.snapshot();
      expect(committed.length).toBe(1);
      const replay = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'replay-test',
        }),
      );
      expect(replay.status).toBe(200);
      expect(yield* Effect.promise(() => replay.json())).toEqual(result);
      expect(harness.snapshot().invocations.length).toBe(1);
      expect(harness.snapshot().committed).toEqual(committed);
    }),
  );

  suite.effect('resolves an owned non-Create commit without requiring the unrelated Create result Read', () =>
    Effect.gen(function* resolveOwnedNonCreateWithoutResultPermission() {
      const assertion = yield* makeAssertion('party-registry', { delegated: true });
      const harness = yield* makePartyActionTestHarness({
        access: 'allowed',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
      });
      let resultReads = 0;
      const deniedCreateResult: ReadRuntimeService = {
        runRead: () =>
          Effect.suspend(() => {
            resultReads += 1;
            return Effect.fail(
              new ReadPermissionDenied({
                code: 'read_permission_denied',
                reason: 'The delegated workload has no generic Party Create result grant',
              }),
            );
          }),
      };
      const app = yield* mountApp(harness, assertion.environment, deniedCreateResult);
      const command = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          'idempotency-key': 'owned-non-create-resolution',
        }),
      );
      expect(command.status).toBe(200);
      const [invocation] = harness.snapshot().invocations;
      assert(invocation !== undefined);
      expect(invocation.actionKey).toBe('party.registry.request-search-rebuild');

      const unrelated = yield* handle(app, recoveryRequest(invocation.actionInvocationId, assertion.otherToken));
      expect(unrelated.status).toBe(200);
      expect(yield* Effect.promise(() => unrelated.json())).toEqual(notStartedResolution);
      expect(resultReads).toBe(0);

      const resolution = yield* expectCommitResolution(
        app,
        invocation.actionInvocationId,
        assertion.token,
        'COMMITTED',
      );
      expect(resolution).not.toHaveProperty('createResult');
      expect(resultReads).toBe(0);
      expect(harness.snapshot().invocations).toHaveLength(1);
      expect(harness.snapshot().committed).toHaveLength(1);
    }),
  );

  suite.effect(
    'declared not-found, capability-unavailable and unexpected defects retain safe distinct HTTP statuses',
    () =>
      Effect.gen(function* preserveDistinctFailureStatuses() {
        const assertion = yield* makeAssertion();
        // `bindActionTestServices` binds the transition at construction, so one bound service reads
        // the case under test from here instead of rebuilding the harness and web handler per case.
        let transition: (typeof failureCases)[number]['transition'] = notFoundTransition;
        const harness = yield* makePartyActionTestHarness({
          access: 'allowed',
          databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
          ownerRegistration: partyRegistryBackendRegistration,
          services: [
            bindActionTestServices(archivePartyAction, {
              transition: () => Effect.suspend(transition),
            }),
          ],
        });
        const app = yield* mountApp(harness, assertion.environment);
        yield* forEachSequential(failureCases, ({ status, tag, transition: caseTransition }) =>
          Effect.gen(function* verifySafeFailureResponse() {
            transition = caseTransition;

            const response = yield* handle(
              app,
              commandRequest('archive-party', archivePayload, assertion.token, {
                'idempotency-key': `failure-${status}`,
              }),
            );
            expect(response.status).toBe(status);
            expect(response.headers.get('content-type') ?? '').toMatch(/application\/problem\+json/u);
            const body = yield* Effect.promise(() => response.json());
            expect(Predicate.isTagged(body, tag)).toBe(true);
            expect(body.status).toBe(status);
            expect((yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body)).includes('private')).toBe(
              false,
            );
            if (status === 503) {
              expect(body.retryable).toBe(true);
            }
            // Cumulative over the shared harness: every case fails, so nothing may ever commit.
            expect(harness.snapshot().committed.length).toBe(0);
          }),
        );
      }),
  );

  suite.effect('semantically insufficient Party evidence is a declared 422, not a server defect', () =>
    Effect.gen(function* rejectInsufficientPartyEvidence() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({
        access: 'allowed',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
        services: [
          bindActionTestServices(createPartyAction, {
            createOrMatch: () =>
              Effect.fail(
                new PartyEvidenceInsufficient({
                  code: 'party_evidence_insufficient',
                  reason: 'Private evidence diagnostics',
                }),
              ),
          }),
        ],
      });
      const app = yield* mountApp(harness, assertion.environment);

      const response = yield* handle(
        app,
        commandRequest('create-party', createPayload, assertion.token, {
          'idempotency-key': 'evidence-test',
        }),
      );
      expect(response.status).toBe(422);
      const body = yield* Effect.promise(() => response.json());
      expect(body.code).toBe('party_evidence_insufficient');
      expect(body.status).toBe(422);
      expect(
        (yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(body)).includes('Private evidence'),
      ).toBe(false);
      expect(harness.snapshot().committed.length).toBe(0);
    }),
  );

  suite.effect('the Core request hash rejects reuse of an idempotency key for a different command payload', () =>
    Effect.gen(function* rejectIdempotencyPayloadMismatch() {
      const assertion = yield* makeAssertion();
      let executions = 0;
      const harness = yield* makePartyActionTestHarness({
        access: 'allowed',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
        services: [
          bindActionTestServices(createPartyAction, {
            createOrMatch: () =>
              Effect.sync(() => {
                executions += 1;
                return {
                  outcome: 'CREATED' as const,
                  partyRef,
                  decisionRef: {
                    ...partyRef,
                    resourceType: 'party.registry.party-match-decision' as const,
                  },
                };
              }),
          }),
        ],
      });
      const app = yield* mountApp(harness, assertion.environment);

      const first = yield* handle(
        app,
        commandRequest('create-party', createPayload, assertion.token, {
          'idempotency-key': 'hash-test',
        }),
      );
      expect(first.status).toBe(200);
      const changed = yield* handle(
        app,
        commandRequest(
          'create-party',
          {
            candidate: {
              ...createPayload.candidate,
              businessName: 'Different organization',
            },
          },
          assertion.token,
          { 'idempotency-key': 'hash-test' },
        ),
      );
      expect(changed.status).toBe(409);
      const changedBody = yield* Effect.promise(() => changed.json());
      expect(changedBody.code).toBe('action_request_hash_conflict');
      expect(executions).toBe(1);
      expect(harness.snapshot().committed.length).toBe(1);
    }),
  );

  suite.effect('commit resolution requires authentication and a valid invocation without creating an Action', () =>
    Effect.gen(function* validateCommitResolutionRequest() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({ ownerRegistration: partyRegistryBackendRegistration });
      const app = yield* mountApp(harness, assertion.environment);

      const missingAuth = yield* handle(app, recoveryRequest(yield* nextUuid));
      expect(missingAuth.status).toBe(401);
      expect(missingAuth.headers.get('www-authenticate')).toBe('Bearer');
      const malformed = yield* handle(app, recoveryRequest('not-an-id', assertion.token));
      expect(malformed.status).toBe(400);
      const malformedBody = yield* Effect.promise(() => malformed.json());
      expect(Predicate.isTagged(malformedBody, 'PartyCommandInvalidRequestProblem')).toBe(true);
      const absent = yield* handle(app, recoveryRequest(yield* nextUuid, assertion.token));
      expect(absent.status).toBe(200);
      expect(yield* Effect.promise(() => absent.json())).toEqual(notStartedResolution);
      expect(harness.snapshot().invocations.length).toBe(0);
    }),
  );

  suite.effect('a retained in-flight invocation resolves as RUNNING without authorizing automatic command retry', () =>
    Effect.gen(function* resolveOpenInvocationWithoutRetry() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({
        access: 'allowed',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
        services: [
          bindActionTestServices(archivePartyAction, {
            transition: () =>
              Effect.succeed({
                _tag: 'conflict' as const,
                value: archivedParty,
              }),
          }),
        ],
      });
      const app = yield* mountApp(harness, assertion.environment);

      const failed = yield* handle(
        app,
        commandRequest('archive-party', archivePayload, assertion.token, {
          'idempotency-key': 'pending-resolution',
        }),
      );
      expect(failed.status).toBe(409);
      const invocationId = harness.snapshot().invocations[0]?.actionInvocationId;
      expect(Boolean(invocationId)).toBe(true);
      if (invocationId === undefined || invocationId.length === 0) {
        throw new Error('Expected truthy value');
      }
      yield* expectCommitResolution(app, invocationId, assertion.token, 'RUNNING');
      expect(harness.snapshot().invocations.length).toBe(1);
      expect(harness.snapshot().committed.length).toBe(0);
    }),
  );

  suite.effect(
    'actual Core commit acknowledgement loss resolves, the governed Read and a same-key resend return the original decision without rerunning the Action',
    () =>
      Effect.gen(function* recoverOriginalDecisionAfterLostCommitAcknowledgement() {
        const assertion = yield* makeAssertion();
        const decisions = new Map<string, typeof PartyMatchDecisionRecordSchema.Type>();
        const decisionResourceId = yield* nextUuid;
        let executions = 0;
        const harness = yield* makePartyActionTestHarness({
          access: 'allowed',
          databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
          ownerRegistration: partyRegistryBackendRegistration,
          commitAcknowledgement: 'indeterminate-once',
          services: [
            bindActionTestServices(createPartyAction, {
              createOrMatch: (_candidate, actionInvocationId) =>
                Effect.sync(() => {
                  executions += 1;
                  const decisionRef = {
                    ...partyRef,
                    resourceId: decisionResourceId,
                    resourceType: 'party.registry.party-match-decision' as const,
                  };
                  decisions.set(actionInvocationId, {
                    caseRef: null,
                    committedCreateOutcome: 'CREATED',
                    decidedAt: '2026-09-01T00:00:00.000Z',
                    decisionRef,
                    evidenceEvaluation: null,
                    evidenceExplanation: [
                      {
                        reason: 'Verified creation evidence',
                        ruleKey: RuleKeySchema.make('creation-evidence'),
                      },
                    ],
                    matchRuleVersion: 'test-original-rule-v1',
                    operation: 'CREATE',
                    outcome: 'CREATED',
                    partyRef,
                  });
                  return { outcome: 'CREATED' as const, partyRef, decisionRef };
                }),
            }),
          ],
        });
        // Only the ReadRuntime is a typed double: the Action runtime and mounted BFFs are real.
        // Its projection is the exact decision written by the original Action service above.
        const reads: ReadRuntimeService = {
          runRead: (input) =>
            Effect.gen(function* readOriginalDecision() {
              const actor = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(input.principal).pipe(
                Effect.mapError(
                  () =>
                    new ReadPermissionDenied({
                      code: 'read_permission_denied',
                      reason: 'Invalid actor',
                    }),
                ),
              );
              if (actor.principalId !== principal.principalId || actor.tenantId !== principal.tenantId) {
                return yield* new ReadPermissionDenied({
                  code: 'read_permission_denied',
                  reason: 'Decision belongs to another principal',
                });
              }
              if (input.registration.descriptor.readKey === 'party.registry.api.owned-command-result') {
                const query = yield* Schema.decodeUnknownEffect(Schema.Struct({ invocationId: Schema.String }))(
                  input.input,
                ).pipe(
                  Effect.mapError(
                    () =>
                      new ReadHandlerNotFound({
                        code: 'read_handler_not_found',
                        reason: 'No owned invocation identity',
                      }),
                  ),
                );
                const decision = decisions.get(query.invocationId);
                return yield* Schema.decodeUnknownEffect(input.registration.descriptor.resultSchema)(
                  decision === undefined
                    ? {}
                    : {
                        createResult: { decisionRef: decision.decisionRef, outcome: 'CREATED', partyRef },
                      },
                ).pipe(
                  Effect.mapError(
                    () =>
                      new ReadResultValidationError({
                        code: 'read_result_invalid',
                        reason: 'Invalid owned-result fixture',
                      }),
                  ),
                );
              }
              const query = yield* Schema.decodeUnknownEffect(PartyMatchDecisionRequestSchema)(input.input).pipe(
                Effect.mapError(
                  () =>
                    new ReadHandlerNotFound({
                      code: 'read_handler_not_found',
                      reason: 'No decision identity',
                    }),
                ),
              );
              const decision =
                query.actionInvocationId === undefined ? undefined : decisions.get(query.actionInvocationId);
              if (decision === undefined) {
                return yield* new ReadHandlerNotFound({
                  code: 'read_handler_not_found',
                  reason: 'No persisted decision',
                });
              }
              return yield* Schema.decodeEffect(input.registration.descriptor.resultSchema)(decision).pipe(
                Effect.mapError(
                  () =>
                    new ReadResultValidationError({
                      code: 'read_result_invalid',
                      reason: 'Invalid decision fixture',
                    }),
                ),
              );
            }),
        };
        const app = yield* mountApp(harness, assertion.environment, reads);

        const uncertain = yield* handle(
          app,
          commandRequest('create-party', createPayload, assertion.token, {
            'idempotency-key': 'uncertain-create',
          }),
        );
        expect(uncertain.status).toBe(503);
        const body = yield* Effect.promise(() => uncertain.json());
        expect(Predicate.isTagged(body, 'PartyCommandCommitIndeterminateProblem')).toBe(true);
        expect(body.resolution).toBe('RESOLVE_COMMIT');
        expect(body.retryCommand).toBe(false);
        const invocationId = harness.snapshot().invocations[0]?.actionInvocationId;
        expect(Boolean(invocationId)).toBe(true);
        if (invocationId === undefined || invocationId.length === 0) {
          throw new Error('Expected truthy value');
        }
        expect(body.invocationId).toBe(invocationId);
        expect(harness.snapshot().committed.length).toBe(1);
        const committedSnapshot = harness.snapshot();
        const deniedRecovery = yield* handle(app, recoveryRequest(invocationId, assertion.otherToken));
        expect(deniedRecovery.status).toBe(200);
        expect(yield* Effect.promise(() => deniedRecovery.json())).toEqual(notStartedResolution);
        const resolution = yield* expectCommitResolution(app, invocationId, assertion.token, 'COMMITTED');
        expect(resolution.state === 'COMMITTED' ? resolution.createResult : undefined).toEqual({
          decisionRef: {
            ...partyRef,
            resourceId: decisionResourceId,
            resourceType: 'party.registry.party-match-decision',
          },
          outcome: 'CREATED',
          partyRef,
        });
        const missingReadAuth = yield* handle(app, decisionRequest(invocationId));
        expect(missingReadAuth.status).toBe(401);
        const deniedRead = yield* handle(app, decisionRequest(invocationId, assertion.otherToken));
        expect(deniedRead.status).toBe(403);
        const recovered = yield* handle(app, decisionRequest(invocationId, assertion.token));
        expect(recovered.status).toBe(200);
        expect(yield* Effect.promise(() => recovered.json())).toEqual(decisions.get(invocationId));
        const replay = yield* handle(
          app,
          commandRequest('create-party', createPayload, assertion.token, {
            'idempotency-key': 'uncertain-create',
          }),
        );
        expect(replay.status).toBe(200);
        expect(yield* Effect.promise(() => replay.json())).toEqual({
          decisionRef: decisions.get(invocationId)?.decisionRef,
          outcome: 'CREATED',
          partyRef,
        });
        expect(executions).toBe(1);
        expect(harness.snapshot().committed).toEqual(committedSnapshot.committed);
        expect(harness.snapshot().invocations.length).toBe(1);
      }),
  );
});

const browserHeaders = {
  accept: 'application/json, text/plain, */*',
  'accept-encoding': 'gzip, deflate, br, zstd',
  'accept-language': 'cs-CZ,cs;q=0.9,en;q=0.8',
  'cache-control': 'no-cache',
  cookie: 'ontos-session=opaque',
  origin: 'https://party.ontos.test',
  referer: 'https://party.ontos.test/parties',
  'sec-ch-ua': '"Chromium";v="141", "Not?A_Brand";v="8"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)',
  'x-trace-id': 'closed-payload-trace',
} as const;

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('full browser headers reach the Read and the Action; only the Idempotency-Key is decoded', () =>
    Effect.gen(function* acceptBrowserHeaders() {
      const assertion = yield* makeAssertion();
      const harness = yield* makePartyActionTestHarness({
        access: 'allowed',
        databaseIdentities: PARTY_REGISTRY_DATABASE_IDENTITY_ENROLLMENT,
        ownerRegistration: partyRegistryBackendRegistration,
      });
      const decision: typeof PartyMatchDecisionRecordSchema.Type = {
        caseRef: null,
        committedCreateOutcome: 'CREATED',
        decidedAt: '2026-09-01T00:00:00.000Z',
        decisionRef: { ...partyRef, resourceType: 'party.registry.party-match-decision' },
        evidenceEvaluation: null,
        evidenceExplanation: [
          { reason: 'Verified creation evidence', ruleKey: RuleKeySchema.make('creation-evidence') },
        ],
        matchRuleVersion: 'closed-payload-rule-v1',
        operation: 'CREATE',
        outcome: 'CREATED',
        partyRef,
      };
      let reads = 0;
      const readRuntime: ReadRuntimeService = {
        runRead: (input) =>
          Effect.suspend(() => {
            reads += 1;
            return Schema.decodeEffect(input.registration.descriptor.resultSchema)(decision).pipe(
              Effect.mapError(
                () =>
                  new ReadResultValidationError({ code: 'read_result_invalid', reason: 'Invalid decision fixture' }),
              ),
            );
          }),
      };
      const app = yield* mountApp(harness, assertion.environment, readRuntime);
      const actionInvocationId = yield* nextUuid;

      const read = yield* handle(app, decisionRequest(actionInvocationId, assertion.token, browserHeaders));
      expect(read.status).toBe(200);
      expect(yield* Effect.promise(() => read.json())).toEqual(decision);
      expect(reads).toBe(1);

      const oversizedKey = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          ...browserHeaders,
          'idempotency-key': 'k'.repeat(201),
        }),
      );
      expect(oversizedKey.status).toBe(400);
      yield* Schema.decodeUnknownEffect(PartyCommandInvalidRequestProblemSchema)(
        yield* Effect.promise(() => oversizedKey.json()),
      );
      expect(harness.snapshot().invocations.length).toBe(0);
      const action = yield* handle(
        app,
        commandRequest('request-search-rebuild', {}, assertion.token, {
          ...browserHeaders,
          'idempotency-key': 'closed-action-browser-headers',
        }),
      );
      expect(action.status).toBe(200);
      expect(harness.snapshot().committed[0]?.transport).toEqual({
        correlationId: 'party-command-test',
        idempotencyKey: 'closed-action-browser-headers',
        traceId: 'closed-payload-trace',
      });
    }),
  );
});
