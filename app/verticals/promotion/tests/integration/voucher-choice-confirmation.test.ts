import { randomUUID } from 'node:crypto';

import { COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context-contracts/portal-session';
import {
  PurchasePurposeContextOutcomeSchema,
  PurchasePurposeContextRequestSchema,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type { PurchasePurposeContextRequest } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { getReadHandler, getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { VerifyPromotionProofRequestSchema } from '@app/promotion-contracts/verify-promotion-proof';
import type { VerifyPromotionProofRequest } from '@app/promotion-contracts/verify-promotion-proof';
import { Layer, Cause, DateTime, Effect, Exit, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { admitPurchaseCandidateRead } from '../../src/api/admit-purchase-candidate.read.ts';
import { getReadRun } from '../../../../packages/core-runtime/src/reads/definition.ts';
import { verifyPromotionProofRead } from '../../src/api/verify-promotion-proof.read.ts';
import { PromotionEvaluationFailure, PromotionExternalFactSource } from '../../src/services/evaluation.service.ts';
import {
  purchaseCandidateAdmissionsFor,
  voucherChoiceConfirmationsFor,
  VoucherChoiceRecordUnavailable,
  voucherChoicesHash,
} from '../../src/services/voucher-choice-admission.service.ts';
import { confirmVoucherChoices } from '../../src/services/voucher-choice-confirmation.service.ts';
import { purchaseCandidateAdmissions } from '../../src/services/persistence-schema.service.ts';
import { makePersistenceFixture, nativeServices } from '../support/persistence.fixture.ts';
import { asStorefrontWorkload } from '../support/storefront-workload-scope.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * A signed-in customer's Voucher choice at Promotion (E29, #1957, ADR-0041) against a real PostgreSQL, as the request
 * role under row level security: the production admission Read writes the customer's own first hop, the production
 * confirmation service has the storefront workload confirm the exact choices of the holder Customer Context verified,
 * and the production verify Read answers a choice only for a current confirmation. Customer Context is the only fixture.
 */
const storefrontId = randomUUID();
const otherStorefrontId = randomUUID();
const marketId = randomUUID();
const customerA = randomUUID();
const customerB = randomUUID();
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);
const CONTEXT_REF = `ccc:purchase:${'x'.repeat(60)}`;
const OTHER_CONTEXT_REF = `ccc:purchase:${'y'.repeat(60)}`;
const voucherA = randomUUID();
const voucherB = randomUUID();
const occurrenceId = 'line-A';

const customerSession = (scope: OperationalScope, principalId: string, trustedStorefrontId = storefrontId) => ({
  ...scope,
  authContextRef: 'portal-session:voucher-choice-test',
  authenticationNamespaceId: COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session' as const,
  correlationId: 'voucher-choice-test',
  principalId,
  trustedStorefrontId,
});
const withActor = (scope: OperationalScope, appId: string): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(scope, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: scope.principalId,
  });
const workload = (scope: OperationalScope, trustedStorefrontId = storefrontId): OperationalScope =>
  asStorefrontWorkload({ ...scope, correlationId: 'voucher-choice-test', trustedStorefrontId });

const claimOf = (scope: OperationalScope, holderId: string): PurchasePurposeContextRequest =>
  Schema.decodeUnknownSync(PurchasePurposeContextRequestSchema)({
    candidateDigest: DIGEST,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: {
        kind: 'PRINCIPAL',
        principalId: holderId,
        purchasingSubject: { kind: 'RETAIL_PROFILE', profileResourceId: 'profile-1' },
      },
      marketId,
      sellingLegalEntityId: scope.legalEntityId,
      storefrontId,
      tenantId: scope.tenantId,
    },
  });

const admitAs = (customer: OperationalScope, transaction: ScopedTransactionExecutor, contextRef = CONTEXT_REF) =>
  Effect.gen(function* admit() {
    const services = yield* getReadServiceFactory(admitPurchaseCandidateRead)(transaction, customer, 'a'.repeat(64));
    return yield* getReadHandler(admitPurchaseCandidateRead)(
      { candidateDigest: DIGEST, contextRef },
      { readKey: admitPurchaseCandidateRead.descriptor.readKey, scope: customer, services },
    );
  });

const refusedAdmission = (probe: OperationalScope, transaction: ScopedTransactionExecutor) =>
  Effect.exit(admitAs(probe, transaction)).pipe(
    Effect.map(
      (exit) =>
        Exit.isFailure(exit) && Cause.findErrorOption(exit.cause).pipe(Option.exists(Schema.is(ReadPermissionDenied))),
    ),
  );

/** The confirmation service with the real tables, the workload asking, and Customer Context naming the holder. */
const confirmAs = (
  scope: OperationalScope,
  transaction: ScopedTransactionExecutor,
  input: { readonly choices: VerifyPromotionProofRequest['request']['voucherChoices']; readonly holder: string },
) =>
  Effect.gen(function* confirm() {
    const claim = claimOf(scope, input.holder);
    const admissions = purchaseCandidateAdmissionsFor(transaction, scope);
    const confirmations = voucherChoiceConfirmationsFor(transaction, scope);
    return yield* confirmVoucherChoices(
      { claim, contextRef: CONTEXT_REF, voucherChoices: input.choices },
      {
        isAdmitted: (key) =>
          admissions
            .isAdmitted(key)
            .pipe(Effect.mapError((cause) => new VoucherChoiceRecordUnavailable({ cause, reason: 'unreadable' }))),
        now: Effect.succeed(DateTime.makeUnsafe('2026-12-23T10:00:00Z')),
        scope,
        store: (key, validTo) =>
          confirmations
            .confirm(key, validTo)
            .pipe(Effect.mapError((cause) => new VoucherChoiceRecordUnavailable({ cause, reason: 'unwritable' }))),
        verifyContext: (verifying) =>
          Effect.succeed(
            Schema.decodeUnknownSync(PurchasePurposeContextOutcomeSchema)({
              _tag: 'PURCHASE_CONTEXT_VERIFIED',
              evidence: {
                candidateDigest: verifying.candidateDigest,
                contextRef: CONTEXT_REF,
                contextRevision: 'purchase-purpose.v1',
                currentness: {
                  evaluatedAt: '2026-12-23T10:00:00.000Z',
                  validFrom: '2026-12-23T09:55:00.000Z',
                  validTo: '2999-01-01T00:00:00.000Z',
                },
                operation: verifying.operation,
                purpose: verifying.purpose,
                scope: verifying.scope,
                subjectAuthority: {
                  kind: 'PROFILE',
                  permission: 'portal',
                  principalId: input.holder,
                  subjectResourceId: 'profile-1',
                },
              },
            }),
          ),
      },
    );
  });

const choicesOf = (...slots: readonly { readonly occurrence: string; readonly voucher: string }[]) => ({
  product: slots.map(({ occurrence, voucher }) => ({ occurrenceId: occurrence, voucherId: voucher })),
});

const requestOf = (
  scope: OperationalScope,
  input: {
    readonly choices: VerifyPromotionProofRequest['request']['voucherChoices'];
    readonly guest?: boolean;
    readonly holder?: string;
  },
): VerifyPromotionProofRequest => {
  const profileRef = {
    moduleId: 'commerce.customer-context',
    resourceId: randomUUID(),
    resourceType: 'commerce.customer-context.retail-customer-profile',
    tenantId: scope.tenantId,
  };
  const unitRef = (resourceType: string) => ({
    moduleId: 'commerce.catalog',
    resourceId: randomUUID(),
    resourceType,
    tenantId: scope.tenantId,
  });
  return Schema.decodeUnknownSync(VerifyPromotionProofRequestSchema)({
    request: {
      purchase: {
        commercialScope: { channelId: 'B2C', marketId, sellingLegalEntityId: scope.legalEntityId },
        currencyCode: 'CZK',
        occurrences: [
          {
            occurrenceId,
            quantity: { amount: '1', unitRef: unitRef('commerce.catalog.product-unit') },
            selection: {
              productRef: unitRef('commerce.catalog.product'),
              variantRef: unitRef('commerce.catalog.variant'),
            },
          },
        ],
        purchaseRef: 'purchase-1',
        purchasingContext: {
          accessDecision: { decisionRef: 'access', decisionRevision: '1' },
          actor:
            input.guest === true
              ? { guestEvidenceRef: 'guest-evidence', guestSessionRef: 'guest-session', kind: 'GUEST' }
              : { kind: 'PRINCIPAL', principalId: input.holder ?? customerA },
          commercialSettingsDecision: { decisionRef: 'settings', decisionRevision: '1' },
          contextRef: `pricing-purpose:${DIGEST}`,
          contextRevision: 'purchase-purpose.v1',
          currencyResolution: { currencyCode: 'CZK', resolutionRef: 'currency', resolutionRevision: '1' },
          subject:
            input.guest === true
              ? { guestEvidenceRef: 'guest-evidence', guestSessionRef: 'guest-session', kind: 'GUEST' }
              : { authorizationSubject: { kind: 'RETAIL' }, kind: 'PROFILE', profileRef },
        },
        tenantId: scope.tenantId,
      },
      voucherChoices: input.choices,
    },
  });
};

const unreachable = Effect.die('the evaluation was reached');
const externalFacts = {
  loadMerchandise: () => unreachable,
  loadShipping: () => unreachable,
  verifyExternalFacts: () => unreachable,
};

/**
 * The production verify Read: whether it refused the request with its `INVALID_CONTEXT` before any evaluation (true), or
 * let it through to the evaluation (false), whatever the evaluation then answers: the owner facts are not the subject here.
 */
const refusedBeforeEvaluation = (
  scope: OperationalScope,
  transaction: ScopedTransactionExecutor,
  request: VerifyPromotionProofRequest,
) =>
  Effect.gen(function* verify() {
    const services = yield* getReadServiceFactory(verifyPromotionProofRead)(transaction, scope, 'a'.repeat(64));
    const run = getReadRun(verifyPromotionProofRead);
    if (run === undefined) {
      return yield* Effect.die('The verify Read must register a run step');
    }
    const { descriptor } = verifyPromotionProofRead;
    // None of these requests carries a GROSS basis, so TAX is never asked: any call is a defect of the test.
    return yield* run(request, {
      access: {},
      call: () => Effect.die('the verify Read asked an owner for a request without a GROSS basis'),
      execution: {
        compositionRevision: 'a'.repeat(64),
        identity: { _tag: 'Request', via: 'person' },
        operationKey: descriptor.readKey,
        owningModuleKey: descriptor.owningModuleKey,
      },
      readKey: descriptor.readKey,
      scope,
      transaction: (body) => body(services, { operationAt: DateTime.makeUnsafe('2026-12-23T10:00:00Z'), sequence: 1 }),
    });
  }).pipe(
    Effect.provideService(PromotionExternalFactSource, externalFacts),
    Effect.exit,
    Effect.map(
      (exit) =>
        Exit.isFailure(exit) &&
        Cause.findErrorOption(exit.cause).pipe(
          Option.filter(Schema.is(PromotionEvaluationFailure)),
          Option.exists(({ code }) => code === 'INVALID_CONTEXT'),
        ),
    ),
  );

const rowCount = (transaction: ScopedTransactionExecutor) =>
  transaction
    .select()
    .from(purchaseCandidateAdmissions)
    .pipe(Effect.map((rows) => rows.length));

const gateScenario = Effect.gen(function* gate() {
  const fixture = yield* makePersistenceFixture();
  const chosen = choicesOf({ occurrence: occurrenceId, voucher: voucherA });
  yield* fixture.prepareOwner((transaction, scope) =>
    Effect.gen(function* verified() {
      const asWorkload = workload(scope);
      const ask = (choices: typeof chosen, holder = customerA) =>
        refusedBeforeEvaluation(asWorkload, transaction, requestOf(scope, { choices, holder }));
      // Before any confirmation the choice is not answered.
      expect(yield* ask(chosen)).toBe(true);
      yield* admitAs(customerSession(scope, customerA), transaction);
      expect(yield* ask(chosen)).toBe(true);
      expect(yield* confirmAs(asWorkload, transaction, { choices: chosen, holder: customerA })).toMatchObject({
        status: 'CONFIRMED',
      });
      expect(yield* ask(chosen)).toBe(false);
      // Another holder, one choice more, one fewer, or a moved slot is not what was confirmed.
      expect(yield* ask(chosen, customerB)).toBe(true);
      expect(
        yield* ask(
          choicesOf({ occurrence: occurrenceId, voucher: voucherA }, { occurrence: 'line-B', voucher: voucherB }),
        ),
      ).toBe(true);
      expect(yield* ask({ product: [] })).toBe(false);
      expect(yield* ask(choicesOf({ occurrence: 'line-B', voucher: voucherA }))).toBe(true);
      expect(yield* ask(choicesOf({ occurrence: occurrenceId, voucher: voucherB }))).toBe(true);
    }),
  );
});

it.layer(Layer.merge(nativeServices, standInDatabaseClock), { excludeTestServices: true })(
  'a signed-in customer Voucher choice at Promotion on native PostgreSQL under the request role',
  (suite) => {
    suite.effect(
      'admits exactly the customer own session on its own first hop, and only for that candidate and context',
      () =>
        Effect.gen(function* admission() {
          const fixture = yield* makePersistenceFixture();
          yield* fixture.prepareOwner((transaction, scope) =>
            Effect.gen(function* admitted() {
              const a = customerSession(scope, customerA);
              expect(yield* admitAs(a, transaction)).toMatchObject({ result: { status: 'ADMITTED' } });
              const reader = purchaseCandidateAdmissionsFor(transaction, workload(scope));
              const key = { candidateDigest: DIGEST, contextRef: CONTEXT_REF, principalId: customerA };
              expect(yield* reader.isAdmitted(key)).toBe(true);
              expect(yield* reader.isAdmitted({ ...key, principalId: customerB })).toBe(false);
              expect(yield* reader.isAdmitted({ ...key, candidateDigest: OTHER_DIGEST })).toBe(false);
              expect(yield* reader.isAdmitted({ ...key, contextRef: OTHER_CONTEXT_REF })).toBe(false);
              const elsewhere = purchaseCandidateAdmissionsFor(transaction, workload(scope, otherStorefrontId));
              expect(yield* elsewhere.isAdmitted(key)).toBe(false);
              // An expired row is no admission.
              yield* transaction
                .update(purchaseCandidateAdmissions)
                .set({ admittedAt: new Date('2000-01-01T00:00:00Z'), expiresAt: new Date('2000-01-01T00:04:00Z') });
              expect(yield* reader.isAdmitted(key)).toBe(false);
            }),
          );
        }),
    );

    suite.effect(
      'refuses the admission to the workload, a staff session or a module acting for the customer, and writes nothing',
      () =>
        Effect.gen(function* refused() {
          const fixture = yield* makePersistenceFixture();
          yield* fixture.prepareOwner((transaction, scope) =>
            Effect.gen(function* probes() {
              const own = customerSession(scope, customerA);
              expect(yield* refusedAdmission(workload(scope), transaction)).toBe(true);
              expect(
                yield* refusedAdmission(
                  { ...own, authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID },
                  transaction,
                ),
              ).toBe(true);
              expect(yield* refusedAdmission(withActor(own, 'commerce-storefront-api'), transaction)).toBe(true);
              expect(yield* refusedAdmission(withActor(own, 'pricing'), transaction)).toBe(true);
              expect(yield* refusedAdmission({ ...own, authMethod: 'api_key' }, transaction)).toBe(true);
              expect(yield* rowCount(transaction)).toBe(0);
            }),
          );
        }),
    );

    suite.effect(
      'confirms the exact choices of the admitted holder, and nothing for a holder that was not admitted',
      () =>
        Effect.gen(function* confirmation() {
          const fixture = yield* makePersistenceFixture();
          const chosen = choicesOf({ occurrence: occurrenceId, voucher: voucherA });
          yield* fixture.prepareOwner((transaction, scope) =>
            Effect.gen(function* notAdmitted() {
              // No admission at all: refused, nothing stored.
              const none = yield* confirmAs(workload(scope), transaction, { choices: chosen, holder: customerA });
              expect(none).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
              const reader = voucherChoiceConfirmationsFor(transaction, workload(scope));
              const key = {
                candidateDigest: DIGEST,
                choicesHash: voucherChoicesHash(chosen),
                holderPrincipalId: customerA,
              };
              expect(yield* reader.isConfirmed(key)).toBe(false);
            }),
          );
          yield* fixture.prepareOwner((transaction, scope) =>
            Effect.gen(function* admitted() {
              yield* admitAs(customerSession(scope, customerA), transaction);
              // Customer A admitted the candidate; the verified holder is customer B.
              const other = yield* confirmAs(workload(scope), transaction, { choices: chosen, holder: customerB });
              expect(other).toMatchObject({ reason: 'ACTOR_MISMATCH', status: 'REJECTED' });
              const confirmed = yield* confirmAs(workload(scope), transaction, { choices: chosen, holder: customerA });
              expect(confirmed).toMatchObject({ status: 'CONFIRMED' });
              const reader = voucherChoiceConfirmationsFor(transaction, workload(scope));
              const key = {
                candidateDigest: DIGEST,
                choicesHash: voucherChoicesHash(chosen),
                holderPrincipalId: customerA,
              };
              expect(yield* reader.isConfirmed(key)).toBe(true);
              expect(yield* reader.isConfirmed({ ...key, holderPrincipalId: customerB })).toBe(false);
              expect(yield* reader.isConfirmed({ ...key, candidateDigest: OTHER_DIGEST })).toBe(false);
              const more = choicesOf(
                { occurrence: occurrenceId, voucher: voucherA },
                { occurrence: 'line-B', voucher: voucherB },
              );
              expect(yield* reader.isConfirmed({ ...key, choicesHash: voucherChoicesHash(more) })).toBe(false);
              expect(yield* reader.isConfirmed({ ...key, choicesHash: voucherChoicesHash({ product: [] }) })).toBe(
                false,
              );
              const moved = choicesOf({ occurrence: 'line-B', voucher: voucherA });
              expect(yield* reader.isConfirmed({ ...key, choicesHash: voucherChoicesHash(moved) })).toBe(false);
              const elsewhere = voucherChoiceConfirmationsFor(transaction, workload(scope, otherStorefrontId));
              expect(yield* elsewhere.isConfirmed(key)).toBe(false);
            }),
          );
        }),
    );

    suite.effect(
      'answers a signed-in choice only for a current confirmation of exactly that holder and those choices',
      () => gateScenario,
    );

    suite.effect('never answers a choice, or a replay by handle, to a customer relayed over the display pair', () =>
      Effect.gen(function* relayed() {
        const fixture = yield* makePersistenceFixture();
        const chosen = choicesOf({ occurrence: occurrenceId, voucher: voucherA });
        yield* fixture.prepareOwner((transaction, scope) =>
          Effect.gen(function* pair() {
            yield* admitAs(customerSession(scope, customerA), transaction);
            yield* confirmAs(workload(scope), transaction, { choices: chosen, holder: customerA });
            // Even with a current confirmation: the customer relayed by Pricing is not the Storefront workload.
            const customerViaPricing = withActor(customerSession(scope, customerA), 'pricing');
            expect(
              yield* refusedBeforeEvaluation(customerViaPricing, transaction, requestOf(scope, { choices: chosen })),
            ).toBe(true);
            const withHandle = {
              ...requestOf(scope, { choices: { product: [] } }),
              handle: { proofId: randomUUID(), tenantId: scope.tenantId },
            };
            const handled = yield* Schema.decodeUnknownEffect(VerifyPromotionProofRequestSchema)(withHandle);
            expect(yield* refusedBeforeEvaluation(customerViaPricing, transaction, handled)).toBe(true);
            // The same customer without a choice and without a handle is the display price and stays unchanged.
            expect(
              yield* refusedBeforeEvaluation(
                customerViaPricing,
                transaction,
                requestOf(scope, { choices: { product: [] } }),
              ),
            ).toBe(false);
          }),
        );
      }),
    );

    suite.effect('leaves a Guest choice and every choice-free request exactly as before', () =>
      Effect.gen(function* unchanged() {
        const fixture = yield* makePersistenceFixture();
        yield* fixture.prepareOwner((transaction, scope) =>
          Effect.gen(function* guest() {
            const asWorkload = workload(scope);
            const chosen = choicesOf({ occurrence: occurrenceId, voucher: voucherA });
            expect(
              yield* refusedBeforeEvaluation(
                asWorkload,
                transaction,
                requestOf(scope, { choices: chosen, guest: true }),
              ),
            ).toBe(false);
            expect(
              yield* refusedBeforeEvaluation(asWorkload, transaction, requestOf(scope, { choices: { product: [] } })),
            ).toBe(false);
          }),
        );
      }),
    );
  },
);
