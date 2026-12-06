/** The declared problems of owner endpoints, by the owner's own tags and statuses, as a consumer reads them. */
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';

/**
 * The delay an owner states with a limit or an outage, in seconds. The generated clients drop response headers, so a
 * delay reaches the consumer only as this member of the declared problem, as the Shell's throttle states its own. An
 * owner that states none omits it; the member is optional so that every existing answer stays valid.
 */
export const ownerRetryAfter = {
  retryAfterSeconds: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
};

/** The declared problems of one generated owner Read endpoint. */
export const ownerReadProblems = <const Prefix extends string>(prefix: Prefix) =>
  [
    makeProblemDetailsSchema(`${prefix}InvalidProblem`, 400),
    makeProblemDetailsSchema(`${prefix}AuthenticationProblem`, 401),
    makeProblemDetailsSchema(`${prefix}ForbiddenProblem`, 403),
    makeProblemDetailsSchema(`${prefix}NotFoundProblem`, 404),
    makeProblemDetailsSchema(`${prefix}PolicyConflictProblem`, 409),
    makeProblemDetailsSchema(`${prefix}PolicyProblem`, 422),
    makeRetryableProblemDetailsSchema(`${prefix}UnavailableProblem`, 503, ownerRetryAfter),
    makeProblemDetailsSchema(`${prefix}InternalProblem`, 500),
  ] as const;

const code = { code: Schema.String };

/** The declared problems of one generated owner Action endpoint; `code` and the commit reference stay readable. */
export const ownerActionProblems = <const Prefix extends string>(prefix: Prefix) =>
  [
    makeProblemDetailsSchema(`${prefix}ActionInvalidProblem`, 400),
    makeProblemDetailsSchema(`${prefix}ActionAuthenticationProblem`, 401),
    makeProblemDetailsSchema(`${prefix}ActionForbiddenProblem`, 403, code),
    makeProblemDetailsSchema(`${prefix}ActionNotFoundProblem`, 404, code),
    makeProblemDetailsSchema(`${prefix}ActionConflictProblem`, 409, code),
    makeProblemDetailsSchema(`${prefix}ActionIneligibleProblem`, 422, code),
    makeProblemDetailsSchema(`${prefix}ActionPreconditionProblem`, 428),
    makeRetryableProblemDetailsSchema(`${prefix}ActionUnavailableProblem`, 503, { ...code, ...ownerRetryAfter }),
    makeProblemDetailsSchema(`${prefix}ActionAlreadyCommittedProblem`, 409, {
      ...code,
      invocationId: Schema.String,
    }),
    makeProblemDetailsSchema(`${prefix}ActionCommitIndeterminateProblem`, 503, { invocationId: Schema.String }),
    makeProblemDetailsSchema(`${prefix}ActionInternalProblem`, 500),
  ] as const;
