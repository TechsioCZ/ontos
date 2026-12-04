import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const appRoot = path.resolve(import.meta.dirname, '../..');
const repositoryRoot = path.resolve(appRoot, '..');

/** Operator playbooks whose commands are run by hand during a release, rollback or incident. */
const PLAYBOOKS = ['app/docs/architecture/DEPLOYMENT.md'];

const FENCE = /^\s*(?:```|~~~)/u;
const SCRIPT_PATH = /(?:^|[\s"'(=])(?:\.\/)?(?<path>scripts\/[\w./-]+\.(?:mts|ts|mjs|js|sh|json))(?=$|[\s"'):;,])/gu;
const PNPM_SCRIPT = /(?:^|[\s;&|(])pnpm\s+(?:run\s+)?(?<script>[a-z][\w:.-]*)/gu;
const PNPM_BUILTINS = new Set([
  'add',
  'dlx',
  'exec',
  'i',
  'install',
  'remove',
  'rm',
  'run',
  'store',
  'up',
  'update',
  'why',
]);

const ManifestSchema = Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) });

/** Fenced blocks and inline code spans: the text an operator copies into a shell. */
const commandText = (source: string): readonly string[] => {
  const code: string[] = [];
  let fenced = false;
  for (const line of source.split('\n')) {
    if (FENCE.test(line)) {
      fenced = !fenced;
    } else if (fenced) {
      code.push(line);
    } else {
      code.push(...[...line.matchAll(/`(?<span>[^`]+)`/gu)].map(({ groups }) => groups?.['span'] ?? ''));
    }
  }
  return code;
};

const playbookCommands = PLAYBOOKS.map((file) => ({
  code: commandText(readFileSync(path.join(repositoryRoot, file), 'utf-8')),
  file,
}));

it('runs only app scripts that exist from the operator playbooks', () => {
  const missing = playbookCommands.flatMap(({ code, file }) =>
    code
      .flatMap((snippet) => [...snippet.matchAll(SCRIPT_PATH)].map(({ groups }) => groups?.['path'] ?? ''))
      .filter((scriptPath) => !existsSync(path.join(appRoot, scriptPath)))
      .map((scriptPath) => `${file} -> ${scriptPath}`),
  );
  expect(missing).toEqual([]);
});

it('names only app/package.json scripts in the operator playbooks', () => {
  const { scripts } = Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(
    readFileSync(path.join(appRoot, 'package.json'), 'utf-8'),
  );
  const missing = playbookCommands.flatMap(({ code, file }) =>
    code
      .flatMap((snippet) => [...snippet.matchAll(PNPM_SCRIPT)].map(({ groups }) => groups?.['script'] ?? ''))
      .filter((script) => !PNPM_BUILTINS.has(script) && !Object.hasOwn(scripts, script))
      .map((script) => `${file} -> pnpm ${script}`),
  );
  expect(missing).toEqual([]);
});
