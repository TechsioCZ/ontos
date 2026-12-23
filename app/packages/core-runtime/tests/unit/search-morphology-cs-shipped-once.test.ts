import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { CS_LEXICON_META_V2 } from '../../src/search/lexical/morphology/cs-data-v2-meta.ts';
import { loadShippedCsMorphologyLexicons } from '../../src/search/lexical/morphology/live.ts';

it.effect('concurrent first loads unpack the shipped pack once and share one lexicon', () =>
  Effect.gen(function* concurrentFirstLoads() {
    const [left, right] = yield* Effect.all([loadShippedCsMorphologyLexicons, loadShippedCsMorphologyLexicons], {
      concurrency: 'unbounded',
    });
    expect(left.current.kind).toBe('loaded');
    expect(right.current.kind).toBe('loaded');
    if (left.current.kind === 'loaded' && right.current.kind === 'loaded') {
      expect(left.current.lexicon).toBe(right.current.lexicon);
    }
    expect(left.initialized()).toEqual([CS_LEXICON_META_V2.dataVersion]);
  }),
);
