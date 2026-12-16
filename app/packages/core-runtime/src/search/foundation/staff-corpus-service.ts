import { Context } from 'effect';
import type { Effect } from 'effect';

import type { OperationalScope } from '../../operations/context.ts';
import type { LexicalFailure } from '../lexical/contracts.ts';
import type { CoreSearchProjectionInvalid, CoreSearchProjectionUnavailableError } from '../projection.ts';
import type { CoreSearchStructuredPageRequestInput } from '../structured/contracts.ts';
import type { CoreSearchStaffAuthorization, CoreSearchStaffPage, CoreSearchStaffReferencePage } from './contracts.ts';

/**
 * The staff corpus read port. The registered units are exactly the admitted ones
 * (`admitCoreSearchStaffRegistration` is `indexed`); any other unit serves nothing, even when an
 * authorization names it, and so does a unit registered under another registration fingerprint
 * than the authorization's decision (`coreSearchStaffRegisteredAuthorization`). Both page methods
 * read the corpus under the caller's authorization
 * intersected with the scope's legal entity (`coreSearchStaffEffectiveAuthorization`):
 * visibility and the hidden field parts are applied before matching, typo statistics, ordering,
 * counting and limiting, and a caller sees the same answer whatever hidden entries or hidden text
 * exist. Nothing derived from an entry, unit, epoch or text the caller may not see enters a page,
 * its basis, its occurrence evidence or its cursor. The cursor binds the request, the
 * authorization (registration fingerprints included) and the serving epoch of every authorized unit, as one snapshot with the hits: a
 * continuation survives row writes (a keyset seek over the current visible population) and stops
 * only when the authorization or such a serving epoch changes.
 */
export interface CoreSearchStaffCorpusService {
  readonly queryPage: (
    request: CoreSearchStructuredPageRequestInput,
    authorization: CoreSearchStaffAuthorization,
    scope: OperationalScope,
  ) => Effect.Effect<
    CoreSearchStaffPage,
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError | LexicalFailure
  >;
  /** Same ordered window and continuation, without hydrating full hit evidence. */
  readonly queryReferencePage: (
    request: CoreSearchStructuredPageRequestInput,
    authorization: CoreSearchStaffAuthorization,
    scope: OperationalScope,
  ) => Effect.Effect<
    CoreSearchStaffReferencePage,
    CoreSearchProjectionInvalid | CoreSearchProjectionUnavailableError | LexicalFailure
  >;
}

export class CoreSearchStaffCorpus extends Context.Service<CoreSearchStaffCorpus, CoreSearchStaffCorpusService>()(
  '@app/core-runtime/search/foundation/staff-corpus-service/CoreSearchStaffCorpus',
) {}
