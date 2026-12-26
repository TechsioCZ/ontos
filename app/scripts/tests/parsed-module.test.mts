import { expect, it } from 'effect-rstest';
import { parseSync } from 'oxc-parser';

import { parsedModule } from '../parsed-module.mts';

const exampleFile = 'example.ts';
const moduleOptions = { sourceType: 'module' } as const;

for (const file of [exampleFile, 'example.mts', 'example.tsx']) {
  it(`shares equivalent explicit and inferred TypeScript module parses for ${file}`, () => {
    const lang = file.endsWith('.tsx') ? 'tsx' : 'ts';
    const explicit = { ...moduleOptions, astType: 'ts', lang } as const;
    const source = lang === 'tsx' ? 'export const item = <div />;' : 'export const item: number = 1;';
    const sources = new Map([[file, source]]);
    const inferred = parseSync(file, source, moduleOptions);
    const typed = parseSync(file, source, explicit);
    expect(typed.errors).toEqual([]);
    expect(inferred.errors).toEqual(typed.errors);
    expect(inferred.program).toEqual(typed.program);
    const parsed = parsedModule(sources, file, source, moduleOptions);
    expect(parsedModule(sources, file, source, explicit).program).toBe(parsed.program);
    expect(parsedModule(new Map(sources), file, source, explicit).program).not.toBe(parsed.program);
  });
}

it('replaces syntax errors on edit and isolates files with identical text', () => {
  const sources = new Map<string, string>();
  const file = exampleFile;
  const broken = 'export const value = ;';
  const fixed = 'export const value = 1;';
  const previous = parsedModule(sources, file, broken, moduleOptions);
  expect(previous.errors.length).toBeGreaterThan(0);
  const current = parsedModule(sources, file, fixed, moduleOptions);
  expect(current.errors).toEqual([]);
  expect(parsedModule(sources, 'other.ts', fixed, moduleOptions)).not.toBe(current);
  expect(parsedModule(sources, file, broken, moduleOptions)).not.toBe(previous);
});

it('preserves script inference, declaration files, other languages and nonstandard parser options', () => {
  const sources = new Map<string, string>();
  const file = exampleFile;
  const source = 'const item: number = 1;';
  const parsed = parsedModule(sources, file, source, moduleOptions);
  expect(parsed.program.sourceType).toBe('module');
  expect(parsedModule(sources, file, source, {}).program.sourceType).toBe('script');
  expect(parsedModule(sources, file, source, { ...moduleOptions, lang: 'js' }).errors.length).toBeGreaterThan(0);
  expect(parsedModule(sources, file, source, { ...moduleOptions, range: true })).not.toBe(parsed);
  for (const other of ['other.d.ts', 'other.d.mts', 'other.cts', 'other.mjs']) {
    expect(parsedModule(sources, other, source, moduleOptions)).not.toBe(
      parsedModule(sources, other, source, moduleOptions),
    );
  }
});
