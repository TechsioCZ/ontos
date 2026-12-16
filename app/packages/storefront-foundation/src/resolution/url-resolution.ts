import { StorefrontMarketContextSchema, StorefrontPublicOutcomeSchema } from '@app/storefront-url-contracts';
import type { StorefrontMarketSelection, StorefrontPublicOutcome } from '@app/storefront-url-contracts';
import { Context, Schema } from 'effect';
import type { Effect, Redacted } from 'effect';

import { ResolutionDiagnosticSchema } from './resolution-diagnostic.ts';
import type { ResolutionReason } from './resolution-diagnostic.ts';

/** The request as it arrived: nothing is normalized yet. `rawHost` is the header the ingress profile trusts. */
export interface PublicUrlRequest {
  /** The signed-in visitor's session; absent for a Guest. */
  readonly customerSession?: Redacted.Redacted;
  /** The Market the visitor explicitly chose, as the storefront's backend holds it. It is checked with its owner. */
  readonly marketSelection?: StorefrontMarketSelection;
  readonly rawHost: string;
  readonly rawPath: string;
  readonly rawQuery: string;
}

/**
 * What a public outcome is as far as a diagnostic is concerned: its kind, and where it states one, its reason, as in
 * `UNAVAILABLE:INDETERMINATE`. A page and a redirect are answers no diagnostic stands behind.
 */
type PublicAnswer = StorefrontPublicOutcome extends infer Outcome
  ? Outcome extends { readonly outcome: infer Kind extends string; readonly reason: infer Why extends string }
    ? `${Kind}:${Why}`
    : Outcome extends { readonly outcome: infer Kind extends string }
      ? Kind
      : never
  : never;

const answers = (...kinds: readonly PublicAnswer[]): ReadonlySet<string> => new Set(kinds);
const answerOf = (outcome: StorefrontPublicOutcome): string =>
  'reason' in outcome ? `${outcome.outcome}:${outcome.reason}` : outcome.outcome;

const NOT_FOUND_UNKNOWN = 'NOT_FOUND:UNKNOWN' satisfies PublicAnswer;
const NOT_FOUND_MASKED = 'NOT_FOUND:MASKED' satisfies PublicAnswer;
const UNAVAILABLE_CONFIGURATION = 'UNAVAILABLE:CONFIGURATION' satisfies PublicAnswer;
const unknown = answers(NOT_FOUND_UNKNOWN);
const masked = answers(NOT_FOUND_MASKED);
const unpublished = answers('NOT_FOUND:UNPUBLISHED');
const indeterminate = answers('UNAVAILABLE:INDETERMINATE');

/**
 * The public answers each reason may stand behind, reason for reason: a diagnostic names the public reason it stands
 * behind and not another, so `OWNER_INDETERMINATE` is never served as `OWNER_UNAVAILABLE`. A reason that kept a target
 * apart from a missing one names only answers that do not tell them apart; an outage is never answered as absence, and
 * nothing but an attested retirement is answered gone. No reason stands behind a page or a redirect: those carry no
 * diagnostic, and every other outcome carries one.
 */
const answersOf = {
  ADDRESS_RETIRED: answers('GONE'),
  ADDRESS_RETIRED_NOT_ATTESTED: answers(NOT_FOUND_UNKNOWN, NOT_FOUND_MASKED),
  ADDRESS_STATE_UNPROVEN: indeterminate,
  ADDRESS_STORE_UNAVAILABLE: indeterminate,
  ADDRESS_UNKNOWN: unknown,
  APPLICATION_NOT_ACTIVE: answers(NOT_FOUND_UNKNOWN, NOT_FOUND_MASKED, UNAVAILABLE_CONFIGURATION),
  APPLICATION_SUSPENDED: answers(NOT_FOUND_UNKNOWN, NOT_FOUND_MASKED, UNAVAILABLE_CONFIGURATION),
  CONFIGURATION_CONFLICT: answers(NOT_FOUND_UNKNOWN, NOT_FOUND_MASKED, UNAVAILABLE_CONFIGURATION),
  CONTENT_NOT_PUBLISHED: unpublished,
  FORBIDDEN: answers('FORBIDDEN', NOT_FOUND_MASKED),
  HOST_ADMISSION_REFUSED: answers(UNAVAILABLE_CONFIGURATION),
  HOST_ADMISSION_UNAVAILABLE: indeterminate,
  HOST_CONFLICT: answers(NOT_FOUND_UNKNOWN, UNAVAILABLE_CONFIGURATION),
  HOST_NOT_CURRENT: unknown,
  HOST_UNKNOWN: unknown,
  INTERNAL_DEFECT: indeterminate,
  INVALID_SELECTION: answers('NOT_FOUND:VARIANT_INVALID'),
  LANGUAGE_MISSING: answers('NOT_FOUND:LANGUAGE_MISSING'),
  LANGUAGE_UNSUPPORTED: unknown,
  MALFORMED_URL: unknown,
  NO_SELECTION: unpublished,
  NOT_DISCLOSED: masked,
  OWNER_CAPABILITY_MISSING: answers('UNAVAILABLE:CAPABILITY_MISSING'),
  OWNER_CONFIGURATION: answers(UNAVAILABLE_CONFIGURATION),
  OWNER_INDETERMINATE: indeterminate,
  OWNER_RATE_LIMITED: answers('RATE_LIMITED'),
  OWNER_RESPONSE_MISMATCH: answers('UNAVAILABLE:INDETERMINATE', 'UNAVAILABLE:OWNER_UNAVAILABLE'),
  OWNER_UNAVAILABLE: answers('UNAVAILABLE:OWNER_UNAVAILABLE'),
  SELECTED_NOT_PUBLISHED: unpublished,
  SELECTED_WITHDRAWN: unpublished,
  SELECTION_REQUIRED: answers('SELECTION_REQUIRED'),
} satisfies Record<ResolutionReason, ReadonlySet<string>>;

/** The outcomes a page or a redirect is: no diagnostic stands behind them. */
const needsNoDiagnostic = (outcome: StorefrontPublicOutcome): boolean =>
  outcome.outcome === 'OK' || outcome.outcome === 'PERMANENT_REDIRECT' || outcome.outcome === 'TEMPORARY_REDIRECT';

/**
 * The one answer to a request: what is served and, for the server only, why. A diagnostic that does not stand behind
 * the public outcome, reason for reason, is refused, and so is a refusal without one: neither can say what the other
 * denies.
 */
export const StorefrontResolutionSchema = Schema.Struct({
  /** For the server's logs and evidence only: no response, header or timing may tell it. */
  diagnostic: Schema.optionalKey(ResolutionDiagnosticSchema),
  /**
   * The Market the request was resolved for, on a page whose address is in a language scope: the page reads it from here
   * and never asks its owner again. Absent for a homepage, whose page reads its own, and for every answer that is no page.
   */
  market: Schema.optionalKey(StorefrontMarketContextSchema),
  publicOutcome: StorefrontPublicOutcomeSchema,
}).check(
  Schema.makeFilter(({ diagnostic, publicOutcome }) => {
    if (diagnostic === undefined) {
      return needsNoDiagnostic(publicOutcome) ? undefined : 'Every outcome but a page or a redirect has a diagnostic';
    }
    return answersOf[diagnostic.reason].has(answerOf(publicOutcome))
      ? undefined
      : 'The diagnostic does not stand behind the public outcome';
  }),
);
export type StorefrontResolution = typeof StorefrontResolutionSchema.Type;

export interface StorefrontUrlResolutionService {
  /** Total: every failure behind it is already one of the public outcomes. */
  readonly resolve: (request: PublicUrlRequest) => Effect.Effect<StorefrontResolution>;
}

export class StorefrontUrlResolution extends Context.Service<StorefrontUrlResolution, StorefrontUrlResolutionService>()(
  '@app/storefront-foundation/resolution/url-resolution/StorefrontUrlResolution',
) {}
