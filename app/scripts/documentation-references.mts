import path from 'node:path';

import { workspacePackageDirectories } from './ci-impact.mts';

/**
 * Links and documented commands of tracked markdown, checked against tracked files only: an untracked local file can
 * neither satisfy nor break a reference. Pure and dependency-free, because ci-plan runs it before anything is
 * installed (scripts/ci/check-documentation-references.sh) and the scripts project runs it through its test.
 */

/** A workspace manifest as far as documented commands need it. */
type ManifestDependencies = Readonly<Record<string, string>>;

export interface DocumentedManifest {
  readonly dependencies?: ManifestDependencies;
  readonly devDependencies?: ManifestDependencies;
  readonly name?: string;
  readonly optionalDependencies?: ManifestDependencies;
  readonly peerDependencies?: ManifestDependencies;
  readonly scripts?: Readonly<Record<string, string>>;
}

/**
 * Scripts a documented `pnpm <script>` may name: any workspace package's, or behind `--filter` those of the packages
 * the filter selects, which a dependency selector widens along the workspace dependency graph.
 */
export interface WorkspaceScripts {
  readonly any: ReadonlySet<string>;
  readonly byPackage: ReadonlyMap<string, ReadonlySet<string>>;
  readonly dependencies: ReadonlyMap<string, ReadonlySet<string>>;
}

export const workspaceScripts = (manifests: readonly DocumentedManifest[]): WorkspaceScripts => {
  const named = manifests.flatMap((manifest) =>
    manifest.name === undefined ? [] : [{ ...manifest, name: manifest.name }],
  );
  const names = new Set(named.map(({ name }) => name));
  return {
    any: new Set(manifests.flatMap((manifest) => Object.keys(manifest.scripts ?? {}))),
    byPackage: new Map(named.map((manifest) => [manifest.name, new Set(Object.keys(manifest.scripts ?? {}))] as const)),
    dependencies: new Map(
      named.map(
        (manifest) =>
          [
            manifest.name,
            new Set(
              [
                manifest.dependencies,
                manifest.devDependencies,
                manifest.optionalDependencies,
                manifest.peerDependencies,
              ].flatMap((group) => Object.keys(group ?? {}).filter((dependency) => names.has(dependency))),
            ),
          ] as const,
      ),
    ),
  };
};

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
  /(?:^|[\s"'(=`<>|&;])(?:\.\/|app\/)?(?<path>scripts\/[\w./-]+\.(?:[cm]?[jt]s|[jt]sx|sh|json|sql))(?=$|[\s"'):;,`<>|&])/gu;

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

/** A literal package name: no glob, path, changed-since or exclusion syntax. */
const PACKAGE_NAME = /^(?:@[\w-]+\/)?[\w-]+(?:\.[\w-]+)*$/u;
/** pnpm's dependency selectors around a package name: `name...`, `name^...`, `...name` and `...^name`. */
const DEPENDENCY_SELECTOR = /^(?<dependents>\.{3}\^?)?(?<name>[^.^].*?)(?<dependencies>\^?\.{3})?$/u;

/**
 * The one package a literal name selects, as pnpm resolves it: the package of that name, else the only scoped package
 * of that unscoped name. Nothing when no package or several match.
 */
const selectedPackage = (name: string, scripts: WorkspaceScripts): string | undefined => {
  if (scripts.byPackage.has(name) || name.startsWith('@')) {
    return scripts.byPackage.has(name) ? name : undefined;
  }
  const scoped = [...scripts.byPackage.keys()].filter(
    (candidate) => candidate.startsWith('@') && candidate.endsWith(`/${name}`),
  );
  return scoped.length === 1 ? scoped[0] : undefined;
};

/** Every package reachable from `start` along `edges`; `start` itself only when a dependency cycle leads back to it. */
const reachable = (start: string, edges: (name: string) => readonly string[]): readonly string[] => {
  const seen = new Set<string>();
  const pending = [...edges(start)];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (!seen.has(next)) {
      seen.add(next);
      pending.push(...edges(next));
    }
  }
  return [...seen];
};

/**
 * The packages one filter selects, or `'any'` for a glob, path, changed-since or exclusion selector this check does
 * not expand. A name that selects no package selects nothing, so a misspelt package fails.
 */
const selectedPackages = (filter: string, scripts: WorkspaceScripts): readonly string[] | 'any' => {
  const { dependencies, dependents, name = '' } = DEPENDENCY_SELECTOR.exec(filter)?.groups ?? {};
  if (!PACKAGE_NAME.test(name)) {
    return 'any';
  }
  const selected = selectedPackage(name, scripts);
  if (selected === undefined) {
    return [];
  }
  const downstream = (dependency: string) =>
    [...scripts.dependencies].flatMap(([dependent, needs]) => (needs.has(dependency) ? [dependent] : []));
  return [
    ...(dependencies?.startsWith('^') === true || dependents?.endsWith('^') === true ? [] : [selected]),
    ...(dependencies === undefined ? [] : reachable(selected, (from) => [...(scripts.dependencies.get(from) ?? [])])),
    ...(dependents === undefined ? [] : reachable(selected, downstream)),
  ];
};

/**
 * Whether the packages an invocation runs in declare its script. Filters that each select by package name are held to
 * the packages they select, dependencies and dependents included; any other selector or no filter is held to any
 * workspace package's scripts.
 */
const declaresScript = (
  { filters, script }: { readonly filters: readonly string[]; readonly script: string },
  scripts: WorkspaceScripts,
): boolean => {
  const selections = filters.map((filter) => selectedPackages(filter, scripts));
  return selections.length === 0 || selections.includes('any')
    ? scripts.any.has(script)
    : selections.some(
        (selection) =>
          selection !== 'any' && selection.some((name) => scripts.byPackage.get(name)?.has(script) === true),
      );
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
