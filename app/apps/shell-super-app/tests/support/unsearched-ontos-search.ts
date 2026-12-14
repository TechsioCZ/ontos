import { Effect, Layer } from 'effect';

import { OntosSearchFactory } from '../../api/ontos-search/service.ts';

const unsearched = () => Effect.die('This case runs no OntOS Search');

/** OntOS Search for Shell read cases that search nothing: any use of it is a defect of the case. */
export const UnsearchedOntosSearchLive = Layer.succeed(OntosSearchFactory, {
  admission: () => ({ prepare: unsearched }),
  fastPath: { search: unsearched, sink: { admitted: unsearched } },
  pages: { page: unsearched, suggest: unsearched },
});
