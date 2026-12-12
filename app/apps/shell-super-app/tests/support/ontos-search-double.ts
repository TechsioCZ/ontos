import { Effect, Layer } from 'effect';

import { OntosSearchFactory } from '../../api/ontos-search/service.ts';

const unexpectedSearch = () => Effect.die('This suite must not execute OntOS Search');

/** Non-search reads capture the closed Shell bag without executing its search definitions. */
export const unusedOntosSearchFactoryLive = Layer.succeed(OntosSearchFactory, {
  admission: () => ({ prepare: unexpectedSearch }),
  fastPath: { search: unexpectedSearch, sink: { admitted: unexpectedSearch } },
  pages: { page: unexpectedSearch, suggest: unexpectedSearch },
});
