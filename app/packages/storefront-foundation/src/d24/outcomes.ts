import './server-only.ts';
import type { StorefrontProblemCode } from '@app/commerce-storefront-api-contracts/error-catalogue';
import type { StorefrontLifecycle } from '@app/commerce-storefront-api-contracts/problems';
import openApi from '@app/commerce-storefront-api-contracts/openapi/storefront-v1.json' with { type: 'json' };
import { Match, Option, Schema } from 'effect';

import { withOptional } from '../optional-key.ts';
import { OwnerCapabilityMissingError } from '../resolution/owner-capability-missing-error.ts';
import { OwnerConfigurationError } from '../resolution/owner-configuration-error.ts';
import { OwnerIndeterminateError } from '../resolution/owner-indeterminate-error.ts';
import { OwnerRateLimitedError } from '../resolution/owner-rate-limited-error.ts';
import { OwnerResponseMismatchError } from '../resolution/owner-response-mismatch-error.ts';
import { OwnerUnavailableError } from '../resolution/owner-unavailable-error.ts';
import type { OwnerFactsError, OwnerRefusal } from '../resolution/owner-answer.ts';
import { OwnerUnavailableRetryError } from './owner-unavailable-retry-error.ts';

/** The Storefront API operations this application reads. Each is named as the OpenAPI document names it. */
export const D24_OPERATIONS = [
  'context.read',
  'contents.list',
  'contents.product-read',
  'contents.read',
  'contents.variant-read',
  'markets.list',
  'me.read',
  'products.availability',
  'products.detail',
  'products.list',
  'products.price',
  'retail-product-price.read',
  'search.full',
  'search.list',
  'search.suggestions',
] as const;
export type D24Operation = (typeof D24_OPERATIONS)[number];

/**
 * What an API refusal means to this application. A refusal the owner discloses is an answer; a failure says nothing
 * about whether the thing asked for exists; `SESSION_REFUSED` is the customer session being refused, which only a read
 * that sent one can meet and which never turns into a public read.
 */
export type Disposition =
  | { readonly kind: 'REFUSAL'; readonly outcome: OwnerRefusal['outcome'] }
  | {
      readonly failure: 'CONFIGURATION' | 'INDETERMINATE' | 'MISMATCH' | 'RATE_LIMITED' | 'UNAVAILABLE';
      readonly kind: 'FAILURE';
    }
  | { readonly kind: 'SESSION_REFUSED' };

const refused = (outcome: OwnerRefusal['outcome']): Disposition => ({ kind: 'REFUSAL', outcome });
const failed = (failure: Extract<Disposition, { kind: 'FAILURE' }>['failure']): Disposition => ({
  failure,
  kind: 'FAILURE',
});
const sessionRefused: Disposition = { kind: 'SESSION_REFUSED' };

/**
 * Every public code, as a record: a code the catalogue gains does not compile until this table says what it means. The
 * application's own faults (a refused client, a channel not permitted, a configuration the API reports missing) are
 * `CONFIGURATION`: the visitor is never asked to sign in for them and no challenge of the API is passed on. A change
 * code is no answer to a read, so it is a `MISMATCH`.
 */
export const DISPOSITION_OF_CODE = {
  ACTION_ALREADY_COMMITTED: failed('MISMATCH'),
  ACTION_APPROVAL_REQUIRED: refused('FORBIDDEN'),
  ACTION_AUTHENTICATION_REQUIRED: sessionRefused,
  ACTION_COMMIT_UNCONFIRMED: failed('MISMATCH'),
  ACTION_IDEMPOTENCY_CONFLICT: failed('MISMATCH'),
  ACTION_IDEMPOTENCY_KEY_REQUIRED: failed('MISMATCH'),
  ACTION_INVALID_INPUT: failed('CONFIGURATION'),
  ACTION_PERMISSION_DENIED: refused('FORBIDDEN'),
  ACTION_RATE_LIMITED: failed('RATE_LIMITED'),
  ACTION_REVISION_CONFLICT: failed('MISMATCH'),
  ACTION_REVISION_REQUIRED: failed('MISMATCH'),
  ACTION_SERVICE_UNAVAILABLE: failed('UNAVAILABLE'),
  ASSORTMENT_VERIFICATION_UNAVAILABLE: failed('INDETERMINATE'),
  AUTHORIZATION_UNAVAILABLE: failed('INDETERMINATE'),
  CONSENT_NOT_FOUND: refused('NOT_DISCLOSED'),
  CONSENT_NOTICE_INVALID: failed('MISMATCH'),
  CONSENT_UPDATE_REJECTED: failed('MISMATCH'),
  CONTENT_CHANGES_RESTART_REQUIRED: failed('MISMATCH'),
  CONTENT_LANGUAGE_MISSING: refused('LANGUAGE_MISSING'),
  CONTENT_NOT_FOUND: refused('CONTENT_NOT_PUBLISHED'),
  CONTENT_UNAVAILABLE: failed('UNAVAILABLE'),
  CUSTOMER_DATA_NOT_FOUND: refused('NOT_DISCLOSED'),
  CUSTOMER_DATA_UNAVAILABLE: failed('UNAVAILABLE'),
  CUSTOMER_ENROLLMENT_NOT_FOUND: refused('NOT_DISCLOSED'),
  CUSTOMER_SESSION_EXPIRED: sessionRefused,
  CUSTOMER_SESSION_INVALID: sessionRefused,
  CUSTOMER_SESSION_REQUIRED: sessionRefused,
  INTERNAL_ERROR: failed('UNAVAILABLE'),
  INVITATION_EMAIL_UNVERIFIED: refused('FORBIDDEN'),
  INVITATION_EXPIRED: failed('MISMATCH'),
  INVITATION_NOT_AUTHORIZED: refused('FORBIDDEN'),
  INVITATION_NOT_FOUND: refused('NOT_DISCLOSED'),
  INVITATION_RECIPIENT_MISMATCH: refused('FORBIDDEN'),
  MARKET_SELECTION_REQUIRED: refused('SELECTION_REQUIRED'),
  MARKET_UNAVAILABLE_FOR_SELECTION: refused('INVALID_SELECTION'),
  ORIGIN_NOT_ALLOWED: failed('CONFIGURATION'),
  OWNER_SERVICE_TIMEOUT: failed('UNAVAILABLE'),
  // Demo divergence (demo/sales-crm only): the demo storefronts' portal changes answer these; no read of this
  // application does, so each is a `MISMATCH`.
  PORTAL_ACCOUNT_DISABLED: failed('MISMATCH'),
  PORTAL_CREDENTIALS_INVALID: failed('MISMATCH'),
  PORTAL_CURRENT_PASSWORD_INVALID: failed('MISMATCH'),
  PORTAL_EMAIL_UNVERIFIED: failed('MISMATCH'),
  PORTAL_LINK_INVALID: failed('MISMATCH'),
  PORTAL_SESSION_LIMIT_REACHED: failed('MISMATCH'),
  PRODUCT_DATA_UNAVAILABLE: failed('UNAVAILABLE'),
  PRODUCT_NOT_FOUND_OR_VISIBLE: refused('NOT_DISCLOSED'),
  PROFILE_ACCESS_DENIED: refused('FORBIDDEN'),
  PROFILE_RECONCILIATION_REQUIRED: failed('INDETERMINATE'),
  REQUEST_INVALID: failed('CONFIGURATION'),
  REQUEST_LIMIT_EXCEEDED: failed('RATE_LIMITED'),
  REQUEST_TOO_LARGE: failed('CONFIGURATION'),
  SAVED_ADDRESS_RECONCILIATION_REQUIRED: failed('INDETERMINATE'),
  SEARCH_RESTART_REQUIRED: failed('MISMATCH'),
  SEARCH_UNAVAILABLE: failed('UNAVAILABLE'),
  STOREFRONT_AUTHENTICATION_FAILED: failed('CONFIGURATION'),
  STOREFRONT_CHANNEL_FORBIDDEN: failed('CONFIGURATION'),
  STOREFRONT_CONFIGURATION_UNAVAILABLE: failed('CONFIGURATION'),
  STOREFRONT_NOT_CURRENT: failed('CONFIGURATION'),
  STOREFRONT_NOT_PERMITTED: failed('CONFIGURATION'),
} satisfies Record<StorefrontProblemCode, Disposition>;

const OperationIdSchema = Schema.String.pipe(Schema.brand('StorefrontOperationId'));

const OperationDeclarationSchema = Schema.Struct({
  operationId: OperationIdSchema,
  'x-ontos-error-codes': Schema.Array(Schema.String),
});
const decodeOperation = Schema.decodeUnknownOption(OperationDeclarationSchema);

/** The codes the contract declares for each operation, read from the one published document. */
export const DECLARED_CODES: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.values(openApi.paths).flatMap((methods) =>
    Object.values(methods).flatMap((operation) =>
      Option.match(decodeOperation(operation), {
        onNone: () => [],
        onSome: (declared) => [[declared.operationId, new Set(declared['x-ontos-error-codes'])] as const],
      }),
    ),
  ),
);

/** What an API refusal reached this application as; the diagnostics it keeps stay with the server. */
export interface ApiRefusal {
  readonly code: StorefrontProblemCode;
  /** The id the API gave its own answer, for the server's logs. */
  readonly ownerCorrelation?: string;
  readonly retryAfterSeconds?: number;
  /** The HTTP status the refusal came with, for a reader that must tell a refusal from an outage. */
  readonly status?: number;
  readonly storefrontLifecycle?: StorefrontLifecycle;
}

export const isDeclaredFor = (operation: D24Operation, code: StorefrontProblemCode): boolean =>
  DECLARED_CODES.get(operation)?.has(code) ?? false;

/** A refusal a contract does not declare for the operation is not trusted for what it says. */
export const dispositionOf = (operation: D24Operation, code: StorefrontProblemCode): Disposition =>
  isDeclaredFor(operation, code) ? DISPOSITION_OF_CODE[code] : failed('MISMATCH');

const evidence = ({ code, ownerCorrelation }: ApiRefusal) =>
  withOptional({ ownerCode: code }, 'correlationId', ownerCorrelation);

/** The failure an application-side or owner-side disposition is, with the refusal's own evidence and no cause. */
export const failureOf = (
  failure: Extract<Disposition, { kind: 'FAILURE' }>['failure'],
  refusal: ApiRefusal,
): OwnerFactsError => {
  const stated = withOptional(
    { ...evidence(refusal), reason: `The Storefront API refused with ${refusal.code}` },
    'status',
    refusal.status,
  );
  return Match.value(failure).pipe(
    Match.when(
      'CONFIGURATION',
      () => new OwnerConfigurationError(withOptional(stated, 'storefrontLifecycle', refusal.storefrontLifecycle)),
    ),
    Match.when('INDETERMINATE', () => new OwnerIndeterminateError(stated)),
    Match.when('MISMATCH', () => new OwnerResponseMismatchError(stated)),
    Match.when(
      'RATE_LIMITED',
      () => new OwnerRateLimitedError(withOptional(stated, 'retryAfterSeconds', refusal.retryAfterSeconds)),
    ),
    Match.when('UNAVAILABLE', () =>
      refusal.retryAfterSeconds === undefined
        ? new OwnerUnavailableError(stated)
        : new OwnerUnavailableRetryError({ ...stated, retryAfterSeconds: refusal.retryAfterSeconds }),
    ),
    Match.exhaustive,
  );
};

export const refusalOf = (outcome: OwnerRefusal['outcome'], refusal: ApiRefusal): OwnerRefusal => ({
  ...evidence(refusal),
  outcome,
});

/** A capability no owner offers yet: never read as "not found", and no other scope stands in for it. */
export const capabilityMissing = (capability: OwnerCapabilityMissingError['capability'], reason: string) =>
  new OwnerCapabilityMissingError({ capability, reason });
