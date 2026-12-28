import { defineTenantModuleEntrypoint, OntosModuleDeploymentContractSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Effect, Layer, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { withModuleOperationExecution } from '../../../../packages/core-runtime/src/modules/module-operation-execution.ts';
import { makeInstalledCatalogFixture } from '../../../../packages/core-runtime/tests/support/installed-catalog.ts';
import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import { PaymentFailedCommitmentCompensationBasisSchema } from '../../shared/domain/payment-refund-basis.ts';
import { requestPaymentRefundAction } from '../../src/actions/request-payment-refund.action.ts';
import { verifyCompensationEvidence } from '../../src/domain/refund-admission.ts';
import { governedCommitmentOutcomeLive } from '../../src/integrations/commitment-outcome-evidence.ts';
import { CommitmentOutcomePort } from '../../src/ports/commitment-outcome-port.ts';
import { PaymentOwnerEvidenceUnavailable } from '../../src/ports/owner-evidence-unavailable.ts';
import { paymentManifest } from '../../vertical.manifest.ts';
import { paymentRegistration } from '../../vertical.registration.ts';

const scope = {
  legalEntityId: '22222222-2222-4222-8222-222222222222',
  tenantId: '11111111-1111-4111-8111-111111111111',
};
const operationScope: OperationalScope = {
  authBindingId: '66666666-6666-4666-8666-666666666666',
  authContextRef: 'better-auth-session:payment-commitment-outcome-test',
  authMethod: 'session',
  correlationId: 'refund-2202',
  legalEntityId: scope.legalEntityId,
  principalId: '33333333-3333-4333-8333-333333333333',
  tenantId: scope.tenantId,
};
const evidenceRef = `order-closure:${'a'.repeat(64)}`;
/** #2202 after a definitive non-commit: Recovery asks Payment to compensate 1309 CZK for this exact Attempt. */
const question = {
  attemptRef: 'attempt-2202',
  purchaseCorrelationId: 'submission-2202',
  scope,
  terminalNonCommitEvidenceRef: evidenceRef,
};

const revision = 'e'.repeat(64);
const verified = trustVerifiedGatewayPrincipalContext(operationScope, revision, {
  assertion: Redacted.make('payment-source'),
  audience: 'payment',
});
// Publish Order’s public read in a test composition alongside Payment’s actual requirements.
const payment = makeModuleContractFixture({ appId: 'payment', moduleId: 'payment.core' });
const order = makeModuleContractFixture({ appId: 'commerce-order', moduleId: 'commerce.order' });
const decodeContract = Schema.decodeUnknownSync(OntosModuleDeploymentContractSchema);
const catalog = makeInstalledCatalogFixture(
  decodeContract({ ...payment, manifest: { ...payment.manifest, requirements: paymentManifest.requirements } }),
  decodeContract({
    ...order,
    manifest: {
      ...order.manifest,
      publicSurface: {
        ...order.manifest.publicSurface,
        api: [{ key: 'commerce.order.public', operationKeys: ['execute'] }],
        operationContracts: [
          {
            apiKey: 'commerce.order.public',
            entrypoint: defineTenantModuleEntrypoint({
              access: 'read',
              authorization: { kind: 'protected' },
              entrypointKey: 'commerce.order.api.order-commitment-state',
              moduleKey: 'commerce.order',
              role: 'api',
            }),
            operationKey: 'execute',
            schemaVersion: '1',
          },
        ],
      },
    },
  }),
);
const execution = {
  loadCatalog: Effect.succeed(catalog),
  ownerRegistration: paymentRegistration,
  phase: 'execution',
  registration: requestPaymentRefundAction,
  revision,
  scope: verified,
} as const;
const governed = governedCommitmentOutcomeLive.pipe(Layer.provide(NodeCrypto.layer));
const configuration = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.unit.invalid/shell-super-app-api',
  }),
);
const closed = {
  _tag: 'ORDER_NOT_COMMITTED_CLOSED',
  attemptId: question.attemptRef,
  closedRevision: 2,
  terminalNonCommitEvidenceRef: evidenceRef,
};
const basis = Schema.decodeUnknownSync(PaymentFailedCommitmentCompensationBasisSchema)({
  _tag: 'FAILED_COMMITMENT_COMPENSATION',
  attemptRef: question.attemptRef,
  closedAgainstLateCommit: true,
  terminalNonCommitEvidenceRef: evidenceRef,
});
// Both clients run unchanged. Only the HTTP peers are simulated.
const ask = (
  response: typeof closed | { readonly _tag: string; readonly attemptId: string; readonly reason: string },
) =>
  Effect.gen(function* askOrder() {
    yield* holdTestModuleCredentials({ payment: 'payment-unit-module-key' });
    const requests: Request[] = [];
    const port = yield* CommitmentOutcomePort;
    const result = yield* withModuleOperationExecution(
      execution,
      port.verifyTerminalNonCommit({ ...question, operationScope: verified }),
    ).pipe(
      Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        return Promise.resolve(
          Response.json(
            requests.length === 1
              ? {
                  apiBaseUrl: '/commerce-order-api',
                  compositionRevision: revision,
                  expiresAt: 2_000_000_000,
                  token: 'order-token',
                }
              : response,
          ),
        );
      }),
      Effect.result,
    );
    const [gateway, read] = requests;
    expect(requests.map((request) => request.url)).toStrictEqual([
      'https://shell.unit.invalid/shell-super-app-api/auth/delegated/gateway-context',
      'https://shell.unit.invalid/commerce-order-api/reads/order-commitment-state',
    ]);
    if (gateway && read) {
      expect(gateway.headers.get('x-api-key')).toBe('payment-unit-module-key');
      expect(yield* Effect.promise(() => gateway.json())).toMatchObject({
        audience: 'commerce-order',
        compositionRevision: revision,
        legalEntityScope: 'subject',
        subject: { _tag: 'Assertion', sourceAssertion: 'payment-source' },
      });
      expect(read.method).toBe('POST');
      expect(read.headers.get('authorization')).toBe('Bearer order-token');
      expect(read.headers.get('x-correlation-id')).toBe(operationScope.correlationId);
      expect(read.headers.get('x-ontos-composition-revision')).toBe(revision);
      expect(yield* Effect.promise(() => read.json())).toStrictEqual({
        terminalNonCommit: { attemptId: question.attemptRef, purchaseCorrelationId: question.purchaseCorrelationId },
      });
    }
    return result;
  }).pipe(Effect.provide(Layer.merge(governed, configuration)));
const unavailablePort = (failure: PaymentOwnerEvidenceUnavailable) =>
  Schema.is(PaymentOwnerEvidenceUnavailable)(failure) && failure.port === 'COMMITMENT_OUTCOME';
describe('#2188 Payment asks Order for terminal non-commit', () => {
  it.effect('never asks Order without the trusted operation scope of the same tenant and Legal Entity', () =>
    Effect.gen(function* missingScope() {
      const port = yield* CommitmentOutcomePort;
      const missing = yield* port.verifyTerminalNonCommit(question).pipe(Effect.flip);
      const foreign = yield* port
        .verifyTerminalNonCommit({
          ...question,
          operationScope: { ...operationScope, legalEntityId: '44444444-4444-4444-8444-444444444444' },
        })
        .pipe(Effect.flip);
      expect(unavailablePort(missing)).toBe(true);
      expect(unavailablePort(foreign)).toBe(true);
    }).pipe(Effect.provide(governed)),
  );

  it.effect('stays unavailable without the Current Order dependency of the executing operation', () =>
    Effect.gen(function* withoutDependency() {
      const port = yield* CommitmentOutcomePort;
      const failure = yield* port.verifyTerminalNonCommit({ ...question, operationScope: verified }).pipe(Effect.flip);
      expect(failure.reason).toBe('The Current Order closure operation is unavailable');
      expect(unavailablePort(failure)).toBe(true);
    }).pipe(Effect.provide(governed)),
  );

  it.effect('admits only the exact closure returned through the refund lease and delegated Order client', () =>
    Effect.gen(function* exact() {
      const outcome = yield* Effect.fromResult(yield* ask(closed));
      expect(Result.isSuccess(verifyCompensationEvidence(basis, outcome))).toBe(true);
      const other = yield* Effect.fromResult(
        yield* ask({ ...closed, terminalNonCommitEvidenceRef: `order-closure:${'b'.repeat(64)}` }),
      );
      expect(Result.isFailure(verifyCompensationEvidence(basis, other))).toBe(true);
    }),
  );
  it.effect('denies open, foreign and malformed answers through the same adapter', () =>
    Effect.gen(function* denied() {
      const open = yield* Effect.fromResult(
        yield* ask({
          _tag: 'ORDER_TERMINAL_NON_COMMIT_NOT_ESTABLISHED',
          attemptId: question.attemptRef,
          reason: 'OUTCOME_UNKNOWN',
        }),
      );
      expect(Result.isFailure(verifyCompensationEvidence(basis, open))).toBe(true);
      for (const answer of [
        { ...closed, attemptId: 'attempt-other' },
        { ...closed, terminalNonCommitEvidenceRef: 'unverified' },
      ]) {
        const failure = yield* Effect.fromResult(yield* ask(answer)).pipe(Effect.flip);
        expect(unavailablePort(failure)).toBe(true);
      }
    }),
  );
});
