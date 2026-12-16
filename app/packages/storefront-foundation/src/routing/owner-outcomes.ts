import { Effect } from 'effect';

import { withOptional } from '../optional-key.ts';
import type { OwnerAnswer, OwnerFactsError, OwnerRefusal, OwnerVerdict } from '../resolution/owner-answer.ts';
import type { OwnerCapabilityMissingError } from '../resolution/owner-capability-missing-error.ts';
import type { ResolutionDiagnostic, ResolutionReason } from '../resolution/resolution-diagnostic.ts';
import type { RefusedTargetResolution } from './target-resolution.ts';

/** What an owner said about its own answer; nothing else of it is kept. */
type Evidence = Pick<ResolutionDiagnostic, 'correlationId' | 'ownerCode' | 'storefrontLifecycle'>;

/** The diagnostic of a reason with the owner's own evidence, and no cause, text or request. */
export const diagnosticOf = (reason: ResolutionReason, evidence: Evidence = {}): ResolutionDiagnostic => {
  const { correlationId, ownerCode, storefrontLifecycle } = evidence;
  return withOptional(
    withOptional(withOptional({ reason }, 'correlationId', correlationId), 'ownerCode', ownerCode),
    'storefrontLifecycle',
    storefrontLifecycle,
  );
};

type ByRefusal = Readonly<
  Partial<
    Record<
      OwnerRefusal['outcome'],
      'CONFIGURATION_CONFLICT' | 'CONTENT_UNUSABLE' | 'FORBIDDEN' | 'LANGUAGE_MISSING' | 'MASKED' | 'SELECTION_REQUIRED'
    >
  >
>;

/**
 * The refusals an owner of each family can give, and what each is. A refusal its family cannot give is not an answer to
 * the ask, so it is never passed on as one.
 */
interface RefusalsOfFamilies {
  readonly CATEGORY: ByRefusal;
  readonly CONTENT: ByRefusal;
  readonly PRODUCT: ByRefusal;
}

const refusalsOf: RefusalsOfFamilies = {
  CATEGORY: {
    FORBIDDEN: 'FORBIDDEN',
    LANGUAGE_MISSING: 'LANGUAGE_MISSING',
    NOT_DISCLOSED: 'MASKED',
    SELECTION_REQUIRED: 'SELECTION_REQUIRED',
  },
  CONTENT: {
    CONFIGURATION_CONFLICT: 'CONFIGURATION_CONFLICT',
    CONTENT_NOT_PUBLISHED: 'CONTENT_UNUSABLE',
    FORBIDDEN: 'FORBIDDEN',
    LANGUAGE_MISSING: 'LANGUAGE_MISSING',
    NO_SELECTION: 'CONTENT_UNUSABLE',
    NOT_DISCLOSED: 'MASKED',
    SELECTED_NOT_PUBLISHED: 'CONTENT_UNUSABLE',
    SELECTED_WITHDRAWN: 'CONTENT_UNUSABLE',
    SELECTION_REQUIRED: 'SELECTION_REQUIRED',
  },
  PRODUCT: {
    FORBIDDEN: 'FORBIDDEN',
    LANGUAGE_MISSING: 'LANGUAGE_MISSING',
    NOT_DISCLOSED: 'MASKED',
    SELECTION_REQUIRED: 'SELECTION_REQUIRED',
  },
};

export type OwnerFamily = keyof typeof refusalsOf;

export const mismatch = (evidence: Evidence = {}): RefusedTargetResolution => ({
  diagnostic: diagnosticOf('OWNER_RESPONSE_MISMATCH', evidence),
  outcome: 'UNAVAILABLE',
});

/** A refusal of an owner, each kept as what it is. */
export const refusalResolution = (family: OwnerFamily, refusal: OwnerRefusal): RefusedTargetResolution => {
  const outcome = refusalsOf[family][refusal.outcome];
  return outcome === undefined ? mismatch(refusal) : { diagnostic: diagnosticOf(refusal.outcome, refusal), outcome };
};

/** What a hidden or absent target is answered with, whatever asked and however it was found out. */
export const masked: RefusedTargetResolution = { diagnostic: diagnosticOf('NOT_DISCLOSED'), outcome: 'MASKED' };

/** The configuration of the application itself does not allow the ask; no owner is told. */
export const misconfigured: RefusedTargetResolution = {
  diagnostic: diagnosticOf('OWNER_CONFIGURATION'),
  outcome: 'UNAVAILABLE',
};

/** The ask needs a read no owner offers: the target is blocked on it, and no other read stands in. */
export const capabilityBlocked = (capability: OwnerCapabilityMissingError['capability']): RefusedTargetResolution => ({
  capability,
  diagnostic: diagnosticOf('OWNER_CAPABILITY_MISSING'),
  outcome: 'CAPABILITY_BLOCKED',
});

/** Stops with the resolution of one reason and the owner's evidence of it. */
const stopWith =
  (reason: ResolutionReason) =>
  (error: Evidence): Effect.Effect<never, RefusedTargetResolution> =>
    Effect.fail({ diagnostic: diagnosticOf(reason, error), outcome: 'UNAVAILABLE' });

/** Every way an owner fails to answer, as a resolution to stop with: none says anything of whether the target exists. */
export const stopOnFailure = <A, R>(
  effect: Effect.Effect<A, OwnerFactsError, R>,
): Effect.Effect<A, RefusedTargetResolution, R> =>
  effect.pipe(
    Effect.catchTags({
      OwnerCapabilityMissingError: (error) =>
        Effect.fail<RefusedTargetResolution>({
          capability: error.capability,
          diagnostic: diagnosticOf('OWNER_CAPABILITY_MISSING', error),
          outcome: 'CAPABILITY_BLOCKED',
        }),
      OwnerConfigurationError: stopWith('OWNER_CONFIGURATION'),
      OwnerIndeterminateError: stopWith('OWNER_INDETERMINATE'),
      OwnerRateLimitedError: ({ retryAfterSeconds, ...error }) => {
        const diagnostic = diagnosticOf('OWNER_RATE_LIMITED', error);
        return Effect.fail<RefusedTargetResolution>(
          retryAfterSeconds === undefined
            ? { diagnostic, outcome: 'RATE_LIMITED' }
            : { diagnostic, outcome: 'RATE_LIMITED', retryAfterSeconds },
        );
      },
      OwnerResponseMismatchError: stopWith('OWNER_RESPONSE_MISMATCH'),
      OwnerUnavailableError: stopWith('OWNER_UNAVAILABLE'),
    }),
  );

/** The whole answer an owner discloses, or the resolution to stop with: its refusal or its failure. */
export const disclosedAnswer = <Disclosed extends { readonly outcome: 'DISCLOSED' }, R>(
  family: OwnerFamily,
  asked: Effect.Effect<Disclosed | OwnerRefusal, OwnerFactsError, R>,
): Effect.Effect<Disclosed, RefusedTargetResolution, R> =>
  stopOnFailure(asked).pipe(
    Effect.flatMap((answer) =>
      answer.outcome === 'DISCLOSED' ? Effect.succeed(answer) : Effect.fail(refusalResolution(family, answer)),
    ),
  );

/** The facts an owner discloses, or the resolution to stop with: its refusal or its failure. */
export const disclosedFacts = <Facts, R>(
  family: OwnerFamily,
  asked: Effect.Effect<OwnerAnswer<Facts>, OwnerFactsError, R>,
): Effect.Effect<Facts, RefusedTargetResolution, R> =>
  disclosedAnswer(family, asked).pipe(Effect.map(({ facts }) => facts));

/** Proceeds only on a disclosing verdict. */
export const disclosure = <R>(
  family: OwnerFamily,
  asked: Effect.Effect<OwnerVerdict, OwnerFactsError, R>,
): Effect.Effect<void, RefusedTargetResolution, R> =>
  stopOnFailure(asked).pipe(
    Effect.flatMap((verdict) =>
      verdict.outcome === 'DISCLOSED' ? Effect.void : Effect.fail(refusalResolution(family, verdict)),
    ),
  );
