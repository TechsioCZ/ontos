import { CoreDatabase } from '@app/core-runtime/db/client';
import type { CoreSearchStaffCorpusService } from '@app/core-runtime/search/foundation/contracts';
import { ontosSearchCorpusDeployment } from '@app/core-runtime/search/foundation/staff-corpus';
import { makePostgresCoreSearchStaffCorpus } from '@app/core-runtime/search/structured/live';
import { Context, Effect, Layer } from 'effect';

import { ShellProviderUnavailableError } from './provider-contracts.ts';

/*
 * The staff corpus of one tenant, read in-process by the Shell: Core's structured store over the
 * shared database, bound to the tenant's one OntOS Search corpus scope and the neutral profile. A
 * read runs the gate, the typo and dictionary lookups and the page in one REPEATABLE READ snapshot
 * that Core owns; no owner is called on the discovery path.
 */
export interface OntosSearchCorpusService {
  readonly forTenant: (tenantId: string) => Effect.Effect<CoreSearchStaffCorpusService, ShellProviderUnavailableError>;
}

export class OntosSearchCorpus extends Context.Service<OntosSearchCorpus, OntosSearchCorpusService>()(
  '@app/shell-super-app/api/ontos-search/corpus/OntosSearchCorpus',
) {}

/** The corpus of each tenant over the Core database; a tenant outside the Core domains has none. */
export const OntosSearchCorpusLive = Layer.effect(
  OntosSearchCorpus,
  Effect.gen(function* makeOntosSearchCorpus() {
    const database = yield* CoreDatabase;
    return {
      forTenant: (tenantId: string) =>
        ontosSearchCorpusDeployment(tenantId).pipe(
          Effect.map((deployment) => makePostgresCoreSearchStaffCorpus(database, deployment)),
          Effect.mapError((failure) => new ShellProviderUnavailableError({ cause: { kind: failure._tag } })),
        ),
    };
  }),
);
