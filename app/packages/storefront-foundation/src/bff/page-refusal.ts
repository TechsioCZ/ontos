import '../d24/server-only.ts';
import { Effect } from 'effect';

import type { OwnerAnswer } from '../resolution/owner-answer.ts';
import { PageRefusedError } from './page-refused-error.ts';

/** The facts of a disclosed answer, or the page's refusal: nothing is rendered from a refusal. */
export const requireDisclosed = <Facts>(answer: OwnerAnswer<Facts>): Effect.Effect<Facts, PageRefusedError> =>
  answer.outcome === 'DISCLOSED'
    ? Effect.succeed(answer.facts)
    : Effect.fail(new PageRefusedError({ refusal: answer }));
