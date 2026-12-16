import type {
  CanonicalPublicUrl,
  StorefrontMarketChoices,
  StorefrontPublicOutcome,
} from '@app/storefront-url-contracts';

import { withOptional } from '../optional-key.ts';
import { diagnosticOf } from '../routing/owner-outcomes.ts';
import type { RefusedTargetResolution } from '../routing/target-resolution.ts';
import type { ResolutionDiagnostic, ResolutionReason } from './resolution-diagnostic.ts';
import type { StorefrontResolution } from './url-resolution.ts';

/**
 * Why a request is not a page and not a redirect, as the resolution knows it: the one reason, what the owner said of its
 * own answer, and the few facts a public answer may carry. It is closed over `ResolutionReason`, so a reason without a
 * public answer does not compile, and every reason is the one an operator reads: nothing here is the public status.
 */
export interface UrlRefusal {
  /** The canonical address of a Product the visitor has been shown to exist, for an exact Variant that it does not list. */
  readonly canonicalProduct?: CanonicalPublicUrl;
  readonly choices?: StorefrontMarketChoices;
  /**
   * Whether the owner already disclosed the target, so that saying something of it is no disclosure. It is false until
   * the gate answered; a conflicting configuration found before that is answered as absence.
   */
  readonly disclosed?: boolean;
  readonly evidence?: Pick<ResolutionDiagnostic, 'correlationId' | 'ownerCode' | 'storefrontLifecycle'>;
  readonly reason: ResolutionReason;
  readonly retryAfterSeconds?: number;
  /** Whether the visitor is signed in: only then may a refusal of the owner be told as `FORBIDDEN`. */
  readonly signedIn?: boolean;
}

type Answer = (refusal: UrlRefusal) => StorefrontPublicOutcome;

const notFound =
  (reason: 'LANGUAGE_MISSING' | 'MASKED' | 'UNKNOWN' | 'UNPUBLISHED'): Answer =>
  () => ({ outcome: 'NOT_FOUND', reason });
const unavailable =
  (reason: 'CAPABILITY_MISSING' | 'CONFIGURATION' | 'INDETERMINATE' | 'OWNER_UNAVAILABLE'): Answer =>
  () => ({ outcome: 'UNAVAILABLE', reason });

const unknown = notFound('UNKNOWN');
const masked = notFound('MASKED');
const unpublished = notFound('UNPUBLISHED');
const configuration = unavailable('CONFIGURATION');
const indeterminate = unavailable('INDETERMINATE');

/**
 * What each reason is answered with, reason for reason (B3-F17). An outage, an owner that cannot verify and a missing
 * capability are `UNAVAILABLE` and never one of the answers that mean absence or retirement; nothing but an attested
 * retirement is gone; a reason that could keep a hidden target apart from an absent one is answered as neither.
 */
const answers = {
  ADDRESS_RETIRED: () => ({ outcome: 'GONE' }),
  ADDRESS_RETIRED_NOT_ATTESTED: masked,
  ADDRESS_STATE_UNPROVEN: indeterminate,
  ADDRESS_STORE_UNAVAILABLE: indeterminate,
  ADDRESS_UNKNOWN: unknown,
  APPLICATION_NOT_ACTIVE: configuration,
  APPLICATION_SUSPENDED: configuration,
  CONFIGURATION_CONFLICT: ({ disclosed }) =>
    disclosed === true
      ? { outcome: 'UNAVAILABLE', reason: 'CONFIGURATION' }
      : { outcome: 'NOT_FOUND', reason: 'MASKED' },
  CONTENT_NOT_PUBLISHED: unpublished,
  FORBIDDEN: ({ signedIn }) =>
    signedIn === true ? { outcome: 'FORBIDDEN' } : { outcome: 'NOT_FOUND', reason: 'MASKED' },
  HOST_ADMISSION_REFUSED: configuration,
  HOST_ADMISSION_UNAVAILABLE: indeterminate,
  HOST_CONFLICT: configuration,
  HOST_NOT_CURRENT: unknown,
  HOST_UNKNOWN: unknown,
  INTERNAL_DEFECT: indeterminate,
  INVALID_SELECTION: ({ canonicalProduct }) =>
    canonicalProduct === undefined
      ? { outcome: 'NOT_FOUND', reason: 'VARIANT_INVALID' }
      : { canonicalProduct, outcome: 'NOT_FOUND', reason: 'VARIANT_INVALID' },
  LANGUAGE_MISSING: notFound('LANGUAGE_MISSING'),
  LANGUAGE_UNSUPPORTED: unknown,
  MALFORMED_URL: unknown,
  NO_SELECTION: unpublished,
  NOT_DISCLOSED: masked,
  OWNER_CAPABILITY_MISSING: unavailable('CAPABILITY_MISSING'),
  OWNER_CONFIGURATION: configuration,
  OWNER_INDETERMINATE: indeterminate,
  OWNER_RATE_LIMITED: ({ retryAfterSeconds }) =>
    retryAfterSeconds === undefined ? { outcome: 'RATE_LIMITED' } : { outcome: 'RATE_LIMITED', retryAfterSeconds },
  OWNER_RESPONSE_MISMATCH: indeterminate,
  OWNER_UNAVAILABLE: unavailable('OWNER_UNAVAILABLE'),
  SELECTED_NOT_PUBLISHED: unpublished,
  SELECTED_WITHDRAWN: unpublished,
  SELECTION_REQUIRED: ({ choices }) =>
    choices === undefined
      ? { outcome: 'UNAVAILABLE', reason: 'INDETERMINATE' }
      : { choices, outcome: 'SELECTION_REQUIRED' },
} satisfies Record<ResolutionReason, Answer>;

/**
 * The one projection of a refusal to what the visitor is told and what the server keeps: the public outcome by the
 * table above and the diagnostic with the owner's own evidence. A selection that arrives without its choices is not an
 * answer an owner stands behind, so it is kept as the owner's mismatch and not made up.
 */
export const resolutionOfRefusal = (refusal: UrlRefusal): StorefrontResolution => {
  const reason =
    refusal.reason === 'SELECTION_REQUIRED' && refusal.choices === undefined
      ? 'OWNER_RESPONSE_MISMATCH'
      : refusal.reason;
  return {
    diagnostic: diagnosticOf(reason, refusal.evidence),
    publicOutcome: answers[reason](refusal),
  };
};

/** The refusal an owner-read result is: its reason and evidence are the ones the resolver kept, and nothing else of it. */
export const refusalOfTarget = (
  refused: RefusedTargetResolution,
  context: Pick<UrlRefusal, 'canonicalProduct' | 'choices' | 'signedIn'>,
): UrlRefusal => {
  const { correlationId, ownerCode, reason } = refused.diagnostic;
  const evidence = withOptional(withOptional({}, 'correlationId', correlationId), 'ownerCode', ownerCode);
  // The Content owner has disclosed the page before it says its configuration conflicts, so that may be said of it.
  const refusal: UrlRefusal = { disclosed: refused.outcome === 'CONFIGURATION_CONFLICT', evidence, reason };
  const withProduct = withOptional(
    refusal,
    'canonicalProduct',
    refused.outcome === 'INVALID_SELECTION' ? context.canonicalProduct : undefined,
  );
  const withChoices = withOptional(withProduct, 'choices', context.choices);
  const withWait = withOptional(
    withChoices,
    'retryAfterSeconds',
    refused.outcome === 'RATE_LIMITED' ? refused.retryAfterSeconds : undefined,
  );
  return withOptional(withWait, 'signedIn', context.signedIn);
};
