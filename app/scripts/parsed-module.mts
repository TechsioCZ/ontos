import { parseSync } from 'oxc-parser';
import type { ParserOptions, ParseResult } from 'oxc-parser';

interface ParsedModule {
  readonly result: Readonly<ParseResult>;
  readonly source: string;
}

// Each proof owns its bindings and visitors. They can read the same syntax tree for
// the lifetime of a source snapshot, even when the proof graphs themselves differ.
const snapshots = new WeakMap<ReadonlyMap<string, string>, Map<string, ParsedModule>>();

export const parsedModule = (
  sources: ReadonlyMap<string, string>,
  file: string,
  source: string,
  options: ParserOptions,
): Readonly<ParseResult> => {
  if (
    !/\.(?:ts|mts|tsx)$/u.test(file) ||
    /\.d\.m?ts$/u.test(file) ||
    options.sourceType !== 'module' ||
    (options.astType !== undefined && options.astType !== 'ts') ||
    (options.lang !== undefined && options.lang !== (file.endsWith('.tsx') ? 'tsx' : 'ts')) ||
    Object.keys(options).some((key) => key !== 'sourceType' && key !== 'astType' && key !== 'lang')
  ) {
    return parseSync(file, source, options);
  }
  let modules = snapshots.get(sources);
  if (modules === undefined) {
    modules = new Map();
    snapshots.set(sources, modules);
  }
  const cached = modules.get(file);
  if (cached?.source === source) {
    return cached.result;
  }
  const result = parseSync(file, source, options);
  modules.set(file, { result, source });
  return result;
};
