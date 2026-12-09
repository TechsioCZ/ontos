import type { PriceGroupCompatibilityDecision } from '@app/price-group-catalog-contracts';
import { ValidatePriceGroupCompatibilityRequestSchema } from '@app/price-group-catalog-contracts/validate-price-group-compatibility';
import type { ValidatePriceGroupCompatibilityRequest } from '@app/price-group-catalog-contracts/validate-price-group-compatibility';
import {
  executeValidatePriceGroupCompatibility,
  executeValidatePriceGroupCompatibilityWithAuthorization,
} from '@app/price-group-catalog-contracts/validate-price-group-compatibility/client';
import type { ValidatePriceGroupCompatibilityClientOptions } from '@app/price-group-catalog-contracts/validate-price-group-compatibility/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { GatewayDelegationSubject } from '@app/shared-contracts/gateway-context-server';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect, Match, Option, Redacted, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type {
  PriceGroupCatalogOutcome,
  PriceGroupCompatibilityEvidence,
  PriceGroupInstant,
  PriceGroupRef,
} from '../../shared/domain/price-group-contracts.ts';
import { CustomerPriceGroupCatalogUnavailable } from '../../shared/domain/price-group-errors.ts';
import { CUSTOMER_PRICE_GROUP_COMPATIBILITY_CONTRACT } from '../../shared/domain/price-group-ports.ts';
import type { PriceGroupCatalogPort } from '../../shared/domain/price-group-ports.ts';
import { commerceSourceDelegationSubject } from './source-delegation-subject.ts';

export const PriceGroupCatalogRequirementSchema = Schema.Literals([
  'commerce.customer-context.requirement.assign-customer-price-group-catalog',
  'commerce.customer-context.requirement.assign-counterparty-price-group-catalog',
  'commerce.customer-context.requirement.migrate-customer-price-group-catalog',
  'commerce.customer-context.requirement.migrate-counterparty-price-group-catalog',
]);
export type PriceGroupCatalogRequirement = typeof PriceGroupCatalogRequirementSchema.Type;

const compatibilityContractVersion = 1 as const;
type CompatibilityClientError =
  ReturnType<typeof executeValidatePriceGroupCompatibility> extends Effect.Effect<unknown, infer Failure, unknown>
    ? Failure
    : never;

export type PriceGroupCompatibilityExecutor = (
  payload: ValidatePriceGroupCompatibilityRequest,
  requestCorrelation: string,
) => Effect.Effect<PriceGroupCompatibilityDecision, CompatibilityClientError | CustomerPriceGroupCatalogUnavailable>;

type AuthorizedPriceGroupCompatibilityExecutor = (
  payload: ValidatePriceGroupCompatibilityRequest,
  credential: Redacted.Redacted,
  requestCorrelation: string,
  options: ValidatePriceGroupCompatibilityClientOptions,
) => Effect.Effect<PriceGroupCompatibilityDecision, CompatibilityClientError | CustomerPriceGroupCatalogUnavailable>;

const executeAuthorizedCompatibility: AuthorizedPriceGroupCompatibilityExecutor = (
  payload,
  credential,
  requestCorrelation,
  options,
) =>
  executeValidatePriceGroupCompatibilityWithAuthorization(
    payload,
    Redacted.value(credential),
    requestCorrelation,
    options,
  );

const unavailable = (cause: unknown): CustomerPriceGroupCatalogUnavailable => {
  const failure = new CustomerPriceGroupCatalogUnavailable({
    code: 'customer_price_group_catalog_unavailable',
    reason: 'The Price Group Catalog compatibility decision could not be resolved',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

const unavailableEvidence = (): CustomerPriceGroupCatalogUnavailable =>
  new CustomerPriceGroupCatalogUnavailable({
    code: 'customer_price_group_catalog_unavailable',
    reason: 'The Price Group Catalog returned mismatched compatibility evidence',
  });

const sameReference = (left: PriceGroupRef, right: PriceGroupRef): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

const expectedCurrent = (expected: PriceGroupCompatibilityEvidence | undefined) =>
  expected === undefined
    ? undefined
    : {
        catalogRevision: expected.catalogRevision,
        definitionRevisionId: expected.definitionRevisionId,
        definitionRevisionNumber: expected.definitionRevisionNumber,
        meaningFingerprint: expected.meaningFingerprint,
        priceGroupRef: expected.priceGroupRef,
      };

const matchesExpectedCurrent = (
  expected: PriceGroupCompatibilityEvidence | undefined,
  decision: PriceGroupCompatibilityDecision,
): boolean => {
  if (expected === undefined) {
    return true;
  }
  return Match.value(decision).pipe(
    Match.discriminatorsExhaustive('kind')({
      INCOMPATIBLE: ({ evidence }) =>
        evidence.evaluatedCatalogRevision === expected.catalogRevision &&
        evidence.definitionRevisionId === expected.definitionRevisionId &&
        evidence.definitionRevisionNumber === expected.definitionRevisionNumber &&
        evidence.meaningFingerprint === expected.meaningFingerprint,
      MISSING: () => true,
      RETIRED: () => true,
      USABLE: ({ evidence }) =>
        evidence.catalogRevision === expected.catalogRevision &&
        evidence.definitionRevisionId === expected.definitionRevisionId &&
        evidence.definitionRevisionNumber === expected.definitionRevisionNumber &&
        evidence.meaningFingerprint === expected.meaningFingerprint,
    }),
  );
};

const validateDecision = (
  requestedRef: PriceGroupRef,
  trustedOperationAt: PriceGroupInstant,
  expected: PriceGroupCompatibilityEvidence | undefined,
  decision: PriceGroupCompatibilityDecision,
): Effect.Effect<PriceGroupCompatibilityDecision, CustomerPriceGroupCatalogUnavailable> => {
  const evidence = decision.kind === 'MISSING' ? decision.catalogObservation : decision.evidence;
  const responseRef = decision.kind === 'MISSING' ? decision.priceGroupRef : decision.evidence.priceGroupRef;
  const exactRequest = sameReference(requestedRef, responseRef) && evidence.trustedOperationAt === trustedOperationAt;
  const exactContract =
    decision.kind !== 'USABLE' && decision.kind !== 'INCOMPATIBLE'
      ? true
      : decision.evidence.requiredContract.contractId === CUSTOMER_PRICE_GROUP_COMPATIBILITY_CONTRACT &&
        decision.evidence.requiredContract.version === compatibilityContractVersion;

  return exactRequest && exactContract && matchesExpectedCurrent(expected, decision)
    ? Effect.succeed(decision)
    : Effect.fail(unavailableEvidence());
};

const toCommerceOutcome = (decision: PriceGroupCompatibilityDecision): PriceGroupCatalogOutcome =>
  Match.value(decision).pipe(
    Match.discriminatorsExhaustive('kind')({
      INCOMPATIBLE: ({ evidence }) => ({
        _tag: 'INCOMPATIBLE' as const,
        catalogRevision: evidence.evaluatedCatalogRevision,
        contractId: evidence.requiredContract.contractId,
      }),
      MISSING: () => ({ _tag: 'MISSING' as const }),
      RETIRED: ({ evidence }) => ({
        _tag: 'RETIRED' as const,
        catalogRevision: evidence.acceptedCatalogRevision,
      }),
      USABLE: ({ evidence }) => ({
        _tag: 'USABLE' as const,
        compatibility: evidence,
        priceGroupRef: evidence.priceGroupRef,
      }),
    }),
  );

const requestPayload = (
  priceGroupRef: PriceGroupRef,
  requiredContractId: typeof CUSTOMER_PRICE_GROUP_COMPATIBILITY_CONTRACT,
  trustedOperationAt: PriceGroupInstant,
  expected: PriceGroupCompatibilityEvidence | undefined,
): Effect.Effect<ValidatePriceGroupCompatibilityRequest, CustomerPriceGroupCatalogUnavailable> => {
  if (
    expected !== undefined &&
    (!sameReference(priceGroupRef, expected.priceGroupRef) ||
      expected.requiredContract.contractId !== requiredContractId ||
      expected.requiredContract.version !== compatibilityContractVersion)
  ) {
    return Effect.fail(unavailableEvidence());
  }
  return Schema.decodeUnknownEffect(ValidatePriceGroupCompatibilityRequestSchema)(
    expected === undefined
      ? {
          priceGroupRef,
          requiredContract: { contractId: requiredContractId, version: compatibilityContractVersion },
          trustedOperationAt,
        }
      : {
          expectedCurrent: expectedCurrent(expected),
          priceGroupRef,
          requiredContract: { contractId: requiredContractId, version: compatibilityContractVersion },
          trustedOperationAt,
        },
  ).pipe(Effect.mapError(unavailable));
};

/** The port over one source of Catalog decisions; every decision is checked against the exact request. */
const catalogPortOver = (
  decide: (
    payload: ValidatePriceGroupCompatibilityRequest,
  ) => Effect.Effect<PriceGroupCompatibilityDecision, CompatibilityClientError | CustomerPriceGroupCatalogUnavailable>,
): PriceGroupCatalogPort => ({
  resolveCurrent: (priceGroupRef, requiredContractId, trustedOperationAt, expected) =>
    requestPayload(priceGroupRef, requiredContractId, trustedOperationAt, expected).pipe(
      Effect.flatMap(decide),
      Effect.mapError(unavailable),
      Effect.flatMap((decision) => validateDecision(priceGroupRef, trustedOperationAt, expected, decision)),
      Effect.map(toCommerceOutcome),
    ),
});

export const priceGroupCatalogPort = (
  requestCorrelation: string,
  execute: PriceGroupCompatibilityExecutor = executeValidatePriceGroupCompatibility,
): PriceGroupCatalogPort => catalogPortOver((payload) => execute(payload, requestCorrelation));

/**
 * The port over Core's `call` to the Catalog (a `{ run }` read). Core owns the credential, the route and
 * the decoding; every outcome other than the Catalog's decision is unavailable, never a resolution.
 */
export const priceGroupCatalogPortFromCall = (
  call: (
    payload: ValidatePriceGroupCompatibilityRequest,
  ) => Effect.Effect<CallOutcome<PriceGroupCompatibilityDecision>>,
): PriceGroupCatalogPort =>
  catalogPortOver((payload) =>
    call(payload).pipe(
      Effect.flatMap((outcome) =>
        Option.match(callAnswer(outcome), {
          onNone: () => Effect.fail(unavailable(outcome)),
          onSome: Effect.succeed,
        }),
      ),
    ),
  );

type DelegatedGatewayAcquisition = typeof acquireDelegatedGatewayContext;

const authorizedExecutor =
  (
    subject: GatewayDelegationSubject,
    crypto: SecureRandom.SecureRandom['Service'],
    execute: AuthorizedPriceGroupCompatibilityExecutor,
    acquire: DelegatedGatewayAcquisition,
    operationRequirementKey: PriceGroupCatalogRequirement | undefined,
  ): PriceGroupCompatibilityExecutor =>
  (payload, correlation) => {
    const destination = Match.value(subject).pipe(
      Match.tag('Assertion', ({ scope }) => {
        if (readVerifiedGatewayWorkload(scope) === undefined) {
          return Effect.succeed(subject);
        }
        if (operationRequirementKey === undefined) {
          return Effect.fail(unavailable('The native Catalog operation requirement is missing'));
        }
        return Effect.succeed(
          commerceSourceDelegationSubject(
            scope,
            'pricing.price-group-catalog.price-group.read.compatibility',
            payload,
            operationRequirementKey,
          ),
        );
      }),
      Match.orElse((original) => Effect.succeed(original)),
    );
    return destination.pipe(
      Effect.flatMap((scopedSubject) =>
        acquire(
          {
            audience: 'price-group-catalog',
            callingAppId: 'commerce-customer-context',
            legalEntityScope: 'tenant',
            requestCorrelation: correlation,
            subject: scopedSubject,
          },
          crypto,
        ),
      ),
      Effect.mapError(unavailable),
      Effect.flatMap((issued) =>
        execute(payload, Redacted.make(issued.authorization), correlation, {
          baseUrl: new URL(issued.apiBaseUrl),
          compositionRevision: issued.compositionRevision,
        }),
      ),
    );
  };

export const priceGroupCatalogPortFromEnvironment = Effect.fn('PriceGroupCatalog.portFromEnvironment')(
  function* priceGroupCatalogPortFromEnvironment(
    context: {
      readonly operationRequirementKey?: PriceGroupCatalogRequirement;
      readonly requestCorrelation: string;
      readonly subject: GatewayDelegationSubject;
    },
    execute: AuthorizedPriceGroupCompatibilityExecutor = executeAuthorizedCompatibility,
    acquire: DelegatedGatewayAcquisition = acquireDelegatedGatewayContext,
  ) {
    const crypto = yield* SecureRandom.SecureRandom;
    return priceGroupCatalogPort(
      context.requestCorrelation,
      authorizedExecutor(context.subject, crypto, execute, acquire, context.operationRequirementKey),
    );
  },
);
