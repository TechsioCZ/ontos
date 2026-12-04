import path from 'node:path';

import { workspacePackageDirectories } from './ci-impact.mts';

/**
 * Links and documented commands of tracked markdown, checked against tracked files only: an untracked local file can
 * neither satisfy nor break a reference. Pure and dependency-free, because ci-plan runs it before anything is
 * installed (scripts/ci/check-documentation-references.sh) and the scripts project runs it through its test.
 */

/** A workspace manifest as far as documented commands need it. */
export interface DocumentedManifest {
  readonly name?: string;
  readonly scripts?: Readonly<Record<string, string>>;
}

/** Scripts a documented `pnpm <script>` may name: any workspace package's, or one package's behind `--filter`. */
export interface WorkspaceScripts {
  readonly any: ReadonlySet<string>;
  readonly byPackage: ReadonlyMap<string, ReadonlySet<string>>;
}

export const workspaceScripts = (manifests: readonly DocumentedManifest[]): WorkspaceScripts => ({
  any: new Set(manifests.flatMap((manifest) => Object.keys(manifest.scripts ?? {}))),
  byPackage: new Map(
    manifests.flatMap((manifest) =>
      manifest.name === undefined ? [] : [[manifest.name, new Set(Object.keys(manifest.scripts ?? {}))] as const],
    ),
  ),
});

/** Whether a repository path is a tracked file or a directory holding one. */
export const trackedPaths = (files: readonly string[]): ((repositoryPath: string) => boolean) => {
  const tracked = new Set(files);
  const directories = new Set(
    files.flatMap((file) =>
      file
        .split('/')
        .slice(0, -1)
        .map((_segment, index, segments) => segments.slice(0, index + 1).join('/')),
    ),
  );
  return (repositoryPath) => {
    const normalized = repositoryPath.replace(/\/$/u, '');
    return tracked.has(normalized) || directories.has(normalized);
  };
};

/**
 * The tracked manifests whose scripts a document may name: app/package.json and the package.json of every directory the
 * `packages:` globs of app/pnpm-workspace.yaml match, or why those globs cannot be read.
 */
export const workspaceManifestFiles = (
  files: readonly string[],
  workspaceYaml: string,
): { readonly manifests: readonly string[] } | { readonly unreadable: string } => {
  const appFiles = files.flatMap((file) => (file.startsWith('app/') ? [file.slice('app/'.length)] : []));
  const tracked = new Set(appFiles);
  const workspace = workspacePackageDirectories(
    workspaceYaml,
    (directory) => {
      const prefix = directory === '.' ? '' : `${directory}/`;
      return [
        ...new Set(
          appFiles.flatMap((file) =>
            file.startsWith(prefix) ? [file.slice(prefix.length).split('/', 1)[0] ?? ''] : [],
          ),
        ),
      ];
    },
    (directory) => tracked.has(`${directory}/package.json`),
  );
  return 'unreadable' in workspace
    ? workspace
    : {
        manifests: ['app/package.json', ...workspace.directories.map((directory) => `app/${directory}/package.json`)],
      };
};

/** Documents whose commands an operator or developer runs by hand from `app/` or from a workspace package. */
export const isCommandDocument = (file: string): boolean =>
  file === 'app/README.md' || file.startsWith('app/docs/') || file.startsWith('docs/runbooks/');

/**
 * Deployment descriptors, the root manifest, shell scripts, workflows and hooks: their commands and comments name
 * `scripts/` paths relative to `app/`, and a comment kept naming two provisioning scripts long after they were deleted.
 */
export const isOperationalFile = (file: string): boolean =>
  /^app\/[^/]+\.ya?ml$/u.test(file) ||
  file === 'app/package.json' ||
  file.endsWith('.sh') ||
  /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file) ||
  file === 'lefthook.yml';

/** Every tracked file this check reads. */
export const isCheckedFile = (file: string): boolean => file.endsWith('.md') || isOperationalFile(file);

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
/** pnpm options that select packages; the following word is the selector. */
const PNPM_FILTER_OPTIONS = new Set(['--filter', '--filter-prod', '-F']);
/** pnpm options that consume the following word, so that word is not mistaken for the script. */
const PNPM_VALUE_OPTIONS = new Set([...PNPM_FILTER_OPTIONS, '--dir', '--workspace-concurrency', '-C']);
const SCRIPT_NAME = /^[a-z][\w:.-]*$/u;
const PNPM_INVOCATION = /(?:^|[\s;&|(])pnpm\s+(?<rest>[^;&|)]*)/gu;
const SCRIPT_PATH =
  /(?:^|[\s"'(=`<>])(?:\.\/|app\/)?(?<path>scripts\/[\w./-]+\.(?:[cm]?[jt]s|[jt]sx|sh|json|sql))(?=$|[\s"'):;,`])/gu;

const unquoted = (word: string) => word.replace(/^(?<quote>["'])(?<value>.*)\k<quote>$/u, '$<value>');

/**
 * The package script a `pnpm [options] [run] <script>` invocation names, with the package selectors of its filter
 * options (`--filter x`, `--filter=x`, quoted or not), or nothing for a pnpm built-in.
 */
const pnpmScript = (rest: string): { readonly filters: readonly string[]; readonly script: string } | undefined => {
  const words = rest.trim().split(/\s+/u);
  const filters: string[] = [];
  let index = 0;
  const nextCommandWord = () => {
    while (words[index]?.startsWith('-') === true) {
      const [option = '', attached] = (words[index] ?? '').split('=', 2);
      const value = attached ?? words[index + 1] ?? '';
      if (PNPM_FILTER_OPTIONS.has(option)) {
        filters.push(unquoted(value));
      }
      index += attached === undefined && PNPM_VALUE_OPTIONS.has(option) ? 2 : 1;
    }
    const word = words[index];
    index += 1;
    return word;
  };
  const command = nextCommandWord();
  const script = command === 'run' ? nextCommandWord() : command;
  return script !== undefined && SCRIPT_NAME.test(script) && !PNPM_BUILTINS.has(script)
    ? { filters, script }
    : undefined;
};

/** A literal package name: no glob, path, dependency (`...`, `^`), changed-since or exclusion syntax. */
const PACKAGE_NAME = /^(?:@[\w-]+\/)?[\w-]+(?:\.[\w-]+)*$/u;

/**
 * The scripts of the one package a literal filter selects, as pnpm resolves it: the package of that name, else the only
 * scoped package of that unscoped name. Nothing when no package or several match.
 */
const filteredPackageScripts = (filter: string, scripts: WorkspaceScripts): ReadonlySet<string> | undefined => {
  const exact = scripts.byPackage.get(filter);
  if (exact !== undefined || filter.startsWith('@')) {
    return exact;
  }
  const scoped = [...scripts.byPackage].filter(([name]) => name.startsWith('@') && name.endsWith(`/${filter}`));
  return scoped.length === 1 ? scoped[0]?.[1] : undefined;
};

/**
 * Whether the packages an invocation runs in declare its script. Filters that each name one package are held to those
 * packages' scripts, so a misspelt package fails; a pattern, a path or dependency selector or no filter is held to any
 * workspace package's.
 */
const declaresScript = (
  { filters, script }: { readonly filters: readonly string[]; readonly script: string },
  scripts: WorkspaceScripts,
): boolean =>
  filters.length > 0 && filters.every((filter) => PACKAGE_NAME.test(filter))
    ? filters.some((filter) => filteredPackageScripts(filter, scripts)?.has(script) === true)
    : scripts.any.has(script);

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
  linkDestinations(prose).flatMap((target) => {
    if (target === '' || URL.canParse(target) || target.startsWith('#') || target.startsWith('/')) {
      return [];
    }
    const file = decodeURIComponent(target.split(/[#?]/u, 1)[0] ?? '');
    return file === '' ? [] : [file];
  });

/** Every relative link of one document that resolves to no tracked path. */
export const brokenLinks = (
  file: string,
  source: string,
  isTracked: (repositoryPath: string) => boolean,
): readonly string[] =>
  relativeFileTargets(splitMarkdown(source).prose).flatMap((target) =>
    isTracked(path.posix.normalize(path.posix.join(path.posix.dirname(file), target))) ? [] : [`${file} -> ${target}`],
  );

/** Every `scripts/` path in a text that names no tracked file under `app/`; a directory is not a script. */
export const missingScriptPaths = (
  file: string,
  text: string,
  isTrackedFile: (repositoryPath: string) => boolean,
): readonly string[] =>
  [...text.matchAll(SCRIPT_PATH)].flatMap(({ groups }) => {
    const scriptPath = groups?.['path'] ?? '';
    return isTrackedFile(`app/${scriptPath}`) ? [] : [`${file} -> ${scriptPath}`];
  });

/** Every `scripts/` path and `pnpm <script>` in one document's code that names nothing tracked or declared. */
export const missingCommands = (
  file: string,
  source: string,
  scripts: WorkspaceScripts,
  isTrackedFile: (repositoryPath: string) => boolean,
): readonly string[] =>
  splitMarkdown(source).code.flatMap((snippet) => [
    ...missingScriptPaths(file, snippet, isTrackedFile),
    ...[...snippet.matchAll(PNPM_INVOCATION)].flatMap(({ groups }) => {
      const invocation = pnpmScript(groups?.['rest'] ?? '');
      return invocation === undefined || declaresScript(invocation, scripts)
        ? []
        : [
            `${file} -> pnpm ${[...invocation.filters.flatMap((filter) => ['--filter', filter]), invocation.script].join(' ')}`,
          ];
    }),
  ]);

/**
 * Every broken link in the markdown among the given files, every undeclared command in the command documents among
 * them, and every missing `scripts/` path in the operational files among them.
 */
export const documentationReferenceFailures = (input: {
  readonly documents: readonly { readonly file: string; readonly source: string }[];
  readonly manifests: readonly DocumentedManifest[];
  readonly trackedFiles: readonly string[];
}): readonly string[] => {
  const isTracked = trackedPaths(input.trackedFiles);
  const files = new Set(input.trackedFiles);
  const isTrackedFile = (repositoryPath: string) => files.has(repositoryPath);
  const scripts = workspaceScripts(input.manifests);
  return input.documents.flatMap(({ file, source }) => [
    ...(file.endsWith('.md') ? brokenLinks(file, source, isTracked) : []),
    ...(isCommandDocument(file) ? missingCommands(file, source, scripts, isTrackedFile) : []),
    ...(isOperationalFile(file)
      ? source.split('\n').flatMap((line) => missingScriptPaths(file, line, isTrackedFile))
      : []),
  ]);
};
