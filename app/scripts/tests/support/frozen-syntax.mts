import type { File } from '@babel/types';
import { Predicate } from 'effect';
import type { Program } from 'oxc-parser';

import { parsedModule } from '../../parsed-module.mts';

// Exercise real proof visitors with immutable inputs without freezing every production parse.
export const freezeSyntax = (tree: File | Program): void => {
  const pending: object[] = [tree];
  for (const value of pending) {
    if (!Object.isFrozen(value)) {
      Object.freeze(value);
      pending.push(...Object.values(value).filter(Predicate.isObject));
    }
  }
};

export const freezePrograms = (sources: ReadonlyMap<string, string>): void => {
  for (const [file, source] of sources) {
    freezeSyntax(parsedModule(sources, file, source, { sourceType: 'module' }).program);
  }
};
