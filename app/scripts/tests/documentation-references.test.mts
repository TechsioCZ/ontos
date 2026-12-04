import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

const appRoot = path.resolve(import.meta.dirname, '../..');
const repositoryRoot = path.resolve(appRoot, '..');

/** Tracked paths only: an untracked local file can neither satisfy nor break a reference. */
const gitFiles = (...pathspecs: readonly string[]): readonly string[] =>
  execFileSync('/usr/bin/git', ['ls-files', '-z', '--', ...pathspecs], {
    cwd: repositoryRoot,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    .filter((file) => file !== '');

const trackedFiles: ReadonlySet<string> = new Set(gitFiles());
const trackedDirectories: ReadonlySet<string> = new Set(
  [...trackedFiles].flatMap((file) =>
    file
      .split('/')
      .slice(0, -1)
      .map((_segment, index, segments) => segments.slice(0, index + 1).join('/')),
  ),
);
const isTracked = (repositoryPath: string) => {
  const normalized = repositoryPath.replace(/\/$/u, '');
  return trackedFiles.has(normalized) || trackedDirectories.has(normalized);
};

const readTracked = (file: string) => readFileSync(path.join(repositoryRoot, file), 'utf-8');

/** Documents whose commands an operator or developer runs by hand from `app/` or from a workspace package. */
const isCommandDocument = (file: string) =>
  ['app/README.md', 'app/DEVELOPMENT.md'].includes(file) ||
  file.startsWith('app/docs/') ||
  file.startsWith('docs/runbooks/');

/** pnpm's own commands; any other first word after `pnpm` (and its options) is a package script. */
const PNPM_BUILTINS = new Set([
  'add',
  'approve-builds',
  'audit',
  'bin',
  'config',
  'create',
  'dedupe',
  'deploy',
  'dlx',
  'env',
  'exec',
  'fetch',
  'help',
  'i',
  'import',
  'init',
  'install',
  'licenses',
  'link',
  'list',
  'ln',
  'ls',
  'outdated',
  'pack',
  'patch',
  'patch-commit',
  'prune',
  'publish',
  'rebuild',
  'remove',
  'rm',
  'root',
  'self-update',
  'setup',
  'store',
  'uninstall',
  'unlink',
  'up',
  'update',
  'why',
]);
/** pnpm options that consume the following word, so that word is not mistaken for the script. */
const PNPM_VALUE_OPTIONS = new Set(['--dir', '--filter', '--filter-prod', '--workspace-concurrency', '-C', '-F']);
const SCRIPT_NAME = /^[a-z][\w:.-]*$/u;
const PNPM_INVOCATION = /(?:^|[\s;&|(])pnpm\s+(?<rest>[^;&|)]*)/gu;
const SCRIPT_PATH =
  /(?:^|[\s"'(=])(?:\.\/|app\/)?(?<path>scripts\/[\w./-]+\.(?:mts|cts|ts|tsx|mjs|cjs|js|jsx|sh|json))(?=$|[\s"'):;,`])/gu;

/** The package script a `pnpm [options] [run] <script>` invocation names, or nothing for a pnpm built-in. */
const pnpmScript = (rest: string): string | undefined => {
  const words = rest.trim().split(/\s+/u);
  let index = 0;
  const nextCommandWord = () => {
    while (words[index]?.startsWith('-') === true) {
      index += PNPM_VALUE_OPTIONS.has(words[index] ?? '') ? 2 : 1;
    }
    const word = words[index];
    index += 1;
    return word;
  };
  const command = nextCommandWord();
  const script = command === 'run' ? nextCommandWord() : command;
  return script !== undefined && SCRIPT_NAME.test(script) && !PNPM_BUILTINS.has(script) ? script : undefined;
};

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

/**
 * Reads one link destination starting at `start`: `<...>` up to the closing bracket, otherwise up to whitespace or the
 * parenthesis that closes the link, keeping balanced parentheses inside the destination.
 */
const readDestination = (line: string, start: number): string => {
  let index = start;
  while (line[index] === ' ' || line[index] === '\t') {
    index += 1;
  }
  if (line[index] === '<') {
    const end = line.indexOf('>', index + 1);
    return end === -1 ? '' : line.slice(index + 1, end);
  }
  let depth = 0;
  let destination = '';
  for (const character of line.slice(index)) {
    if (/\s/u.test(character) || (character === ')' && depth === 0)) {
      break;
    }
    if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
    }
    destination += character;
  }
  return destination;
};

const REFERENCE_DEFINITION = /^\s{0,3}\[[^\]]+\]:/u;

/** Destinations of inline links, images and reference definitions on prose lines. */
const linkDestinations = (prose: readonly string[]): readonly string[] =>
  prose.flatMap((line) => [
    ...[...line.matchAll(/\]\(/gu)].map((match) => readDestination(line, match.index + 2)),
    ...(REFERENCE_DEFINITION.test(line) ? [readDestination(line, line.indexOf(']:') + 2)] : []),
  ]);

/**
 * Relative file targets only: URLs, absolute paths and pure `#fragment` links are skipped, and a fragment or query on a
 * file link is dropped, so only the file (or directory) is resolved, never the heading anchor.
 */
const relativeFileTargets = (prose: readonly string[]): readonly string[] =>
  linkDestinations(prose)
    .filter((target) => target !== '' && !URL.canParse(target) && !target.startsWith('#') && !target.startsWith('/'))
    .map((target) => decodeURIComponent(target.split(/[#?]/u, 1)[0] ?? ''))
    .filter((target) => target !== '');

const brokenLinks = (file: string, source: string): readonly string[] =>
  relativeFileTargets(splitMarkdown(source).prose)
    .filter((target) => !isTracked(path.posix.normalize(path.posix.join(path.posix.dirname(file), target))))
    .map((target) => `${file} -> ${target}`);

const ManifestSchema = Schema.Struct({ scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) });
const WorkspaceSchema = Schema.Struct({ packages: Schema.Array(Schema.String) });

/** Scripts of the root manifest and of every workspace package, since runbooks run from a package or use --filter. */
const workspaceScripts = (): ReadonlySet<string> => {
  const { packages } = Schema.decodeUnknownSync(WorkspaceSchema)(parse(readTracked('app/pnpm-workspace.yaml')));
  const manifests = ['app/package.json', ...gitFiles(...packages.map((glob) => `:(glob)app/${glob}/package.json`))];
  return new Set(
    manifests.flatMap((manifest) =>
      Object.keys(Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(readTracked(manifest)).scripts ?? {}),
    ),
  );
};

const missingCommands = (file: string, source: string, scripts: ReadonlySet<string>): readonly string[] =>
  splitMarkdown(source).code.flatMap((snippet) => [
    ...[...snippet.matchAll(SCRIPT_PATH)]
      .map(({ groups }) => groups?.['path'] ?? '')
      .filter((scriptPath) => !trackedFiles.has(`app/${scriptPath}`))
      .map((scriptPath) => `${file} -> ${scriptPath}`),
    ...[...snippet.matchAll(PNPM_INVOCATION)]
      .flatMap(({ groups }) => pnpmScript(groups?.['rest'] ?? '') ?? [])
      .filter((script) => !scripts.has(script))
      .map((script) => `${file} -> pnpm ${script}`),
  ]);

/** A tracked document deleted in the working tree has nothing to read. */
const trackedMarkdown = gitFiles('*.md').filter((file) => existsSync(path.join(repositoryRoot, file)));

it('resolves every relative file link in tracked markdown to a tracked path, ignoring #fragments', () => {
  const sources = trackedMarkdown.map((file) => ({ file, source: readTracked(file) }));
  expect(sources.flatMap(({ file, source }) => brokenLinks(file, source))).toEqual([]);
});

it('parses angle-bracketed and parenthesized link destinations and ignores fragments', () => {
  expect(
    brokenLinks(
      'app/docs/guide.md',
      [
        '[ok](../README.md#setup) [anchor](#local) [web](https://example.com/x)',
        '[spaced](<missing file.md>) [nested](missing_(draft).md) [frag](absent.md#section)',
        '[ref]: <../DEVELOPMENT.md> "title"',
        '`[code](not-a-link.md)`',
      ].join('\n'),
    ),
  ).toEqual([
    'app/docs/guide.md -> missing file.md',
    'app/docs/guide.md -> missing_(draft).md',
    'app/docs/guide.md -> absent.md',
  ]);
});

it('names only tracked app scripts and declared workspace package scripts in command documents', () => {
  const scripts = workspaceScripts();
  const missing = trackedMarkdown
    .filter(isCommandDocument)
    .flatMap((file) => missingCommands(file, readTracked(file), scripts));
  expect(missing).toEqual([]);
});

it('reports a missing script path and an undeclared pnpm script, through options, run and --filter', () => {
  const scripts = new Set(['db:migrate', 'ops:route']);
  expect(
    missingCommands(
      'docs/runbooks/x.md',
      [
        '```sh',
        'node scripts/absent-tool.mts --check && node app/scripts/also-absent.mjs',
        'pnpm db:migrate; pnpm run db:nope; pnpm --filter @app/x ops:route; pnpm -F @app/x run gone',
        'pnpm install --frozen-lockfile && pnpm exec oxfmt x && pnpm <script>',
        '```',
      ].join('\n'),
      scripts,
    ),
  ).toEqual([
    'docs/runbooks/x.md -> scripts/absent-tool.mts',
    'docs/runbooks/x.md -> scripts/also-absent.mjs',
    'docs/runbooks/x.md -> pnpm db:nope',
    'docs/runbooks/x.md -> pnpm gone',
  ]);
});
