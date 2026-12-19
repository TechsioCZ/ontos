import type { CoreSearchStaffCorpusService } from '@app/core-runtime/search/foundation/staff-corpus-service';
import { Context } from 'effect';
import type { Effect } from 'effect';

import type { ShellProviderUnavailableError } from './provider-contracts.ts';

/*
 * The staff corpus of one tenant, read in-process by the Shell: Core's structured store over the
 * shared database, bound to the tenant's one OntOS Search corpus scope and the neutral profile. A
 * read runs the gate, the typo and dictionary lookups and the page in one top-level REPEATABLE READ
 * READ ONLY snapshot that Core owns, only after the governed admission transaction of the search
 * read ended, so a search never holds two connections. Core applies owner visibility inside the page statement
 * before returning the ranked references and titles.
 */
export interface OntosSearchCorpusService {
  readonly forTenant: (
    tenantId: string,
  ) => Effect.Effect<Pick<CoreSearchStaffCorpusService, 'queryReferencePage'>, ShellProviderUnavailableError>;
}

export class OntosSearchCorpus extends Context.Service<OntosSearchCorpus, OntosSearchCorpusService>()(
  '@app/shell-super-app/api/ontos-search/corpus/OntosSearchCorpus',
) {}
