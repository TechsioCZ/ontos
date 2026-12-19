import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { compileStructuredQuery } from '../../src/search/structured/compile.ts';
import { goldenCases, goldenCompileInput, goldenText } from './search-structured-compile-golden-cases.ts';
import { goldenExpectation } from './search-structured-compile-golden.fixture.ts';

it.effect('compiles every fixed question to exactly the output of the compiler before F06', () =>
  Effect.gen(function* compilesAsBefore() {
    const compiled = yield* Effect.all(
      goldenCases.map((question) => compileStructuredQuery(goldenCompileInput(question))),
    );
    // Byte for byte: the rendered tsquery text, the leaves, the prefilter and every score-query item.
    expect(goldenText(compiled)).toBe(goldenExpectation);
  }),
);
