import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

const appRoot = path.resolve(import.meta.dirname, '../..');
const repositoryRoot = path.resolve(appRoot, '..');

/** Documents whose `pnpm <script>` commands must name a real `app/package.json` script. */
const COMMAND_DOCUMENTS = ['app/README.md', 'app/DEVELOPMENT.md', 'app/AGENTS.md'];

/** pnpm's own commands; anything else after `pnpm` is a package script. */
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

const trackedMarkdown = (): readonly string[] =>
  execFileSync('/usr/bin/git', ['ls-files', '-z', '*.md'], {
    cwd: repositoryRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((file) => file !== '' && existsSync(path.join(repositoryRoot, file)));

const FENCE = /^\s*(?:```|~~~)/u;

/** Splits a document into prose lines (inline code removed) and code (fenced blocks and inline spans). */
const splitMarkdown = (source: string) => {
  const prose: string[] = [];
  const code: string[] = [];
  let fenced = false;
  for (const line of source.split('\n')) {
    if (FENCE.test(line)) {
      fenced = !fenced;
    } else if (fenced) {
      code.push(line);
    } else {
      code.push(...[...line.matchAll(/`(?<span>[^`]+)`/gu)].map((match) => match.groups?.['span'] ?? ''));
      prose.push(line.replaceAll(/`[^`]*`/gu, ''));
    }
  }
  return { code, prose };
};

const INLINE_LINK = /\]\(\s*<?(?<target>[^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/gu;
const REFERENCE_DEFINITION = /^\s*\[[^\]]+\]:\s*<?(?<target>[^\s>]+)/u;

const relativeTargets = (prose: readonly string[]) =>
  prose
    .flatMap((line) => [
      ...[...line.matchAll(INLINE_LINK)].map((match) => match.groups?.['target'] ?? ''),
      REFERENCE_DEFINITION.exec(line)?.groups?.['target'] ?? '',
    ])
    .filter((target) => !URL.canParse(target) && !target.startsWith('#') && !target.startsWith('/'))
    .map((target) => decodeURIComponent(target.split(/[#?]/u, 1)[0] ?? ''))
    .filter((target) => target !== '');

it('resolves every relative link in tracked markdown to an existing file', () => {
  const broken = trackedMarkdown().flatMap((file) =>
    relativeTargets(splitMarkdown(readFileSync(path.join(repositoryRoot, file), 'utf-8')).prose)
      .filter((target) => !existsSync(path.resolve(repositoryRoot, path.dirname(file), target)))
      .map((target) => `${file} -> ${target}`),
  );
  expect(broken).toEqual([]);
});

it('names only scripts declared in app/package.json in the application guides', () => {
  const { scripts } = Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(
    readFileSync(path.join(appRoot, 'package.json'), 'utf-8'),
  );
  const missing = COMMAND_DOCUMENTS.filter((file) => existsSync(path.join(repositoryRoot, file))).flatMap((file) =>
    splitMarkdown(readFileSync(path.join(repositoryRoot, file), 'utf-8'))
      .code.flatMap((snippet) => [...snippet.matchAll(/(?:^|[\s;&|(])pnpm\s+(?:run\s+)?(?<script>[a-z][\w:.-]*)/gu)])
      .map((match) => match.groups?.['script'] ?? '')
      .filter((script) => !PNPM_BUILTINS.has(script) && !Object.hasOwn(scripts, script))
      .map((script) => `${file} -> pnpm ${script}`),
  );
  expect(missing).toEqual([]);
});

it('points every backticked scripts/ path in the application guides and app/docs at an existing file', () => {
  const documents = trackedMarkdown().filter(
    (file) => COMMAND_DOCUMENTS.includes(file) || file.startsWith('app/docs/'),
  );
  const missing = documents.flatMap((file) =>
    splitMarkdown(readFileSync(path.join(repositoryRoot, file), 'utf-8'))
      .code.filter((snippet) => /^scripts\/[^\s*<>{}]*$/u.test(snippet))
      .map((snippet) => snippet.replace(/:\d+$/u, ''))
      .filter((scriptPath) => !existsSync(path.join(appRoot, scriptPath)))
      .map((scriptPath) => `${file} -> ${scriptPath}`),
  );
  expect(missing).toEqual([]);
});
