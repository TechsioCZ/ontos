import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

import { Effect, FileSystem, Option, Path, Schema } from 'effect';
import { findNodeAtLocation, parse as parseJsonc, parseTree } from 'jsonc-parser';
import type { ParseError } from 'jsonc-parser';
import { parseSync, Visitor } from 'oxc-parser';
import { parse as parseYaml } from 'yaml';

import type { KnipModelEvidence } from './knip-model.mts';

const EFFECT_TSGO = '@effect/tsgo';
const EFFECT_PLUGIN = '@effect/language-service';
const PACKAGE_MANIFEST = 'package.json';
const Manifest = Schema.fromJsonString(
  Schema.Struct({
    dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    name: Schema.optional(Schema.String),
    optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    ultramodern: Schema.optional(
      Schema.Struct({
        nativeArtifacts: Schema.optional(Schema.Unknown),
        sourceName: Schema.optional(Schema.String),
        supportArtifacts: Schema.optional(Schema.Unknown),
      }),
    ),
    version: Schema.optional(Schema.String),
  }),
);
const InstalledPackage = Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.String }));
const WORKSPACE_CONTRACT = 'topology/reference-topology.json';
const GENERATOR_PACKAGE = '@modern-js/ultramodern-create';
const BUILD_FACADE_EXPORTS = ['ultramodernApiMarker', 'ultramodernDeliveryUnit', 'ultramodernUiMarker'];
const ROUTE_MANIFEST_EXPORTS = [
  'ultramodernLocalisedUrls',
  'ultramodernPublicRoutes',
  'ultramodernRouteConfig',
  'ultramodernRouteMetadata',
  'ultramodernRouteNamespace',
];
const WorkspaceContract = Schema.fromJsonString(
  Schema.Struct({
    shell: Schema.Struct({
      deliveryUnit: Schema.optionalKey(Schema.Struct({ unitId: Schema.String })),
      id: Schema.String,
      path: Schema.String,
    }),
    verticals: Schema.Array(
      Schema.Struct({
        deliveryUnit: Schema.optionalKey(Schema.Struct({ unitId: Schema.String })),
        path: Schema.String,
      }),
    ),
  }),
);
interface ContractApp {
  readonly deliveryUnit?: { readonly unitId: string };
  readonly path: string;
}
const ReleaseCohort = Schema.fromJsonString(
  Schema.Struct({
    packages: Schema.Array(Schema.Struct({ sourceName: Schema.String })),
  }),
);
const HostReleaseCohort = Schema.fromJsonString(
  Schema.Struct({
    packages: Schema.Array(
      Schema.Struct({ sourceName: Schema.String, targetName: Schema.String, version: Schema.String }),
    ),
    release: Schema.Struct({ version: Schema.String }),
  }),
);
const HostArtifacts = Schema.Struct({
  packages: Schema.Record(
    Schema.String,
    Schema.Struct({ request: Schema.NonEmptyString, version: Schema.NonEmptyString }),
  ),
});
const DependencyCatalogs = Schema.Struct({
  catalogs: Schema.optional(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))),
});

/** Read manifests, never execute producer code. Bind every peer to its pinned cohort owner and local host. */
const producerHostEvidence = Effect.fn('QualityAudit.producerHostEvidence')(function* producerHosts(
  appRoot: string,
  workspaces: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readManifest = Effect.fn(function* readHostManifest(file: string) {
    const text = yield* fs.readFileString(file);
    return { file, manifest: yield* Schema.decodeUnknownEffect(Manifest)(text), text };
  });
  const resolveManifest = Effect.fn(function* resolveHostManifest(anchor: string, name: string) {
    for (const directory of createRequire(anchor).resolve.paths(name) ?? []) {
      const candidate = path.join(directory, name, PACKAGE_MANIFEST);
      if (yield* fs.exists(candidate)) {
        return yield* readManifest(yield* fs.realPath(candidate));
      }
    }
    return null;
  });
  const root = yield* readManifest(path.join(appRoot, PACKAGE_MANIFEST));
  const rootRequest =
    root.manifest.dependencies?.[GENERATOR_PACKAGE] ?? root.manifest.devDependencies?.[GENERATOR_PACKAGE];
  if (rootRequest === undefined) {
    return [];
  }
  const workspaceFile = path.join(appRoot, 'pnpm-workspace.yaml');
  const yaml: unknown = (yield* fs.exists(workspaceFile)) ? parseYaml(yield* fs.readFileString(workspaceFile)) : {};
  const catalogs = yield* Schema.decodeUnknownEffect(DependencyCatalogs)(yaml);
  const effectiveRequest = (name: string, request: string) =>
    request.startsWith('catalog:') ? catalogs.catalogs?.[request.slice(8)]?.[name] : request;
  const generator = yield* resolveManifest(root.file, GENERATOR_PACKAGE);
  if (generator === null) {
    return [];
  }
  const cohortFile = path.join(path.dirname(generator.file), 'release-cohort.json');
  if (!(yield* fs.exists(cohortFile))) {
    return [];
  }
  const cohort = yield* Schema.decodeUnknownEffect(HostReleaseCohort)(yield* fs.readFileString(cohortFile));
  const releases = new Map(cohort.packages.map((entry) => [entry.sourceName, entry]));
  const pinned = (name: string, request: string, manifest: typeof Manifest.Type): boolean => {
    const entry = releases.get(name);
    return (
      entry !== undefined &&
      entry.version === cohort.release.version &&
      effectiveRequest(name, request) === `npm:${entry.targetName}@${entry.version}` &&
      manifest.name === entry.targetName &&
      manifest.version === entry.version &&
      manifest.ultramodern?.sourceName === name
    );
  };
  if (!pinned(GENERATOR_PACKAGE, rootRequest, generator.manifest)) {
    return [];
  }
  type HostManifest = Effect.Success<ReturnType<typeof readManifest>>;
  const peerEvidence = Effect.fn(function* provePeerHost(input: {
    readonly declarationSource: string;
    readonly key: string;
    readonly name: string;
    readonly owner: HostManifest;
    readonly pin: (typeof HostArtifacts.Type.packages)[string];
    readonly producer: HostManifest;
    readonly producerName: string;
    readonly workspace: string;
  }) {
    const { declarationSource, key, name, owner, pin, producer, producerName, workspace } = input;
    const categories = (['dependencies', 'devDependencies'] as const).filter(
      (category) => owner.manifest[category]?.[name] === pin.request,
    );
    if (categories.length === 0) {
      return [];
    }
    const host = yield* resolveManifest(owner.file, name);
    const selected = yield* resolveManifest(producer.file, name);
    if (
      host === null ||
      selected?.file !== host.file ||
      host.manifest.name !== name ||
      host.manifest.version !== pin.version
    ) {
      return [];
    }
    const tree = parseTree(owner.text);
    const facts: KnipModelEvidence[] = [];
    for (const category of categories) {
      const declaration =
        tree === undefined ? undefined : findNodeAtLocation(tree, [category, name])?.parent?.children?.[0];
      if (declaration !== undefined) {
        const offset = declaration.offset + 1;
        facts.push({
          ...at(
            declarationSource,
            owner.text,
            offset,
            workspace,
            'native-resolver',
            name,
            `Pinned producer ${producerName} requires the exact ${key} host request ${pin.request}`,
          ),
          anchor: owner.file,
          declarationColumn: offset - owner.text.lastIndexOf('\n', offset - 1),
          declarationLine: owner.text.slice(0, offset).split('\n').length,
          declarationSource,
          dependencyCategory: category,
          owningManifest: owner.file,
          producerManifest: producer.file,
          producerResolved: selected.file,
          resolved: host.file,
          specifier: `${name}/package.json`,
        });
      }
    }
    return facts;
  });
  const producerEvidence = Effect.fn(function* proveProducerHosts(input: {
    readonly declarationSource: string;
    readonly emitted: Set<string>;
    readonly owner: HostManifest;
    readonly producer: HostManifest;
    readonly producerName: string;
    readonly workspace: string;
  }) {
    const { emitted, owner, producer } = input;
    const facts: KnipModelEvidence[] = [];
    for (const key of ['supportArtifacts', 'nativeArtifacts'] as const) {
      const authority = generator.manifest.ultramodern?.[key];
      const artifacts = Schema.decodeUnknownOption(HostArtifacts)(authority);
      if (
        authority === undefined ||
        !isDeepStrictEqual(owner.manifest.ultramodern?.[key], authority) ||
        Option.isNone(artifacts)
      ) {
        continue;
      }
      for (const [name, requirement] of Object.entries(producer.manifest.peerDependencies ?? {})) {
        const pin = artifacts.value.packages[name];
        if (pin !== undefined && (requirement === pin.version || requirement === pin.request) && !emitted.has(name)) {
          const proof = yield* peerEvidence({ ...input, key, name, pin });
          facts.push(...proof);
          if (proof.length > 0) {
            emitted.add(name);
          }
        }
      }
    }
    return facts;
  });
  const evidence: KnipModelEvidence[] = [];
  for (const workspace of workspaces) {
    const declarationSource = workspace === '.' ? PACKAGE_MANIFEST : `${workspace}/${PACKAGE_MANIFEST}`;
    const owner = workspace === '.' ? root : yield* readManifest(path.join(appRoot, declarationSource));
    const queue = Object.entries({ ...owner.manifest.dependencies, ...owner.manifest.devDependencies }).flatMap(
      ([name, request]) => (releases.has(name) ? [{ anchor: owner.file, name, request }] : []),
    );
    const visited = new Set<string>();
    const emitted = new Set<string>();
    for (const edge of queue) {
      const producer = yield* resolveManifest(edge.anchor, edge.name);
      if (producer === null || !pinned(edge.name, edge.request, producer.manifest) || visited.has(producer.file)) {
        continue;
      }
      visited.add(producer.file);
      evidence.push(
        ...(yield* producerEvidence({
          declarationSource,
          emitted,
          owner,
          producer,
          producerName: edge.name,
          workspace,
        })),
      );
      for (const [name, request] of Object.entries({
        ...producer.manifest.dependencies,
        ...producer.manifest.optionalDependencies,
        ...producer.manifest.peerDependencies,
      })) {
        if (releases.has(name)) {
          queue.push({ anchor: producer.file, name, request });
        }
      }
    }
  }
  return evidence;
});
const isContainedDirectory = (value: string): boolean =>
  value.length > 0 && !value.includes('..') && !value.startsWith('/');
const declaredNames = (source: string, names: readonly string[]): readonly string[] =>
  names.filter((name) => new RegExp(String.raw`^export\s+const\s+${name}\b`, 'mu').test(source));
const declaredCohort = (manifest: typeof Manifest.Type, cohort: readonly string[]): readonly string[] =>
  cohort.filter((name) => (manifest.dependencies?.[name] ?? manifest.devDependencies?.[name]) !== undefined);
/** Exact `name@version` specifiers pnpm patches, which the declaring manifest must pin. */
const patchedSpecifiers = (workspaceYaml: string): readonly string[] => {
  const section = workspaceYaml.split('\npatchedDependencies:')[1]?.split(/\n(?=\S)/u)[0] ?? '';
  return section
    .split('\n')
    .flatMap((line) => /^'?(?<specifier>[^'\s:]+)'?:/u.exec(line.trimStart())?.groups?.['specifier'] ?? []);
};
const pinnedPatchedDependencies = (manifest: typeof Manifest.Type, specifiers: readonly string[]): readonly string[] =>
  specifiers.flatMap((specifier) => {
    const separator = specifier.lastIndexOf('@');
    const name = specifier.slice(0, separator);
    const version = specifier.slice(separator + 1);
    const declared = manifest.dependencies?.[name] ?? manifest.devDependencies?.[name];
    return declared === version ? [name] : [];
  });
const documentsBuiltInPlugin = (readme: string): boolean =>
  readme.includes('A wrapper for both [TSRS](https://github.com/oxc-project/tsrs) and [TypeScript-Go]') &&
  readme.includes('Adding the `@effect/tsgo` dependency to your project.') &&
  readme.includes('Configuring your `tsconfig.json` to use the Effect Language Service plugin.') &&
  readme.includes('"name": "@effect/language-service"');
class InvalidTsconfig extends Schema.TaggedError<InvalidTsconfig>()('InvalidTsconfig', {
  file: Schema.String,
  offset: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
}) {}
const Tsconfig = Schema.Struct({
  compilerOptions: Schema.optional(
    Schema.Struct({
      plugins: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String }))),
      types: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
  exclude: Schema.optional(Schema.Array(Schema.String)),
  files: Schema.optional(Schema.Array(Schema.String)),
  include: Schema.optional(Schema.Array(Schema.String)),
});
const parseTsconfig = Effect.fn('QualityAudit.parseTsconfig')(function* parseTsconfigEffect(
  file: string,
  source: string,
) {
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(source, errors, {
    allowTrailingComma: true,
  });
  const [error] = errors;
  if (error !== undefined) {
    return yield* new InvalidTsconfig({ file, offset: error.offset });
  }
  return yield* Schema.decodeUnknownEffect(Tsconfig)(parsed);
});
const at = (
  source: string,
  text: string,
  offset: number,
  workspace: string,
  kind: KnipModelEvidence['kind'],
  target: string,
  reason: string,
): KnipModelEvidence => ({
  column: offset - text.lastIndexOf('\n', offset - 1),
  kind,
  line: text.slice(0, offset).split('\n').length,
  reason,
  source,
  target,
  workspace,
});
const contractFact = (
  contractText: string,
  anchor: string,
  workspace: string,
  kind: KnipModelEvidence['kind'],
  target: string,
  reason: string,
): KnipModelEvidence =>
  at(
    WORKSPACE_CONTRACT,
    contractText,
    Math.max(contractText.indexOf(JSON.stringify(anchor)), 0),
    workspace,
    kind,
    target,
    reason,
  );
const packageName = (specifier: string): string | undefined => {
  if (/^(?:[./#]|[a-z]+:)/u.test(specifier)) {
    return undefined;
  }
  return specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
};
const uncomment = (file: string, source: string | undefined): string | undefined => {
  if (source === undefined) {
    return undefined;
  }
  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0) {
    return undefined;
  }
  let result = source;
  for (const comment of parsed.comments) {
    result =
      result.slice(0, comment.start) +
      result.slice(comment.start, comment.end).replaceAll(/[^\n]/gu, ' ') +
      result.slice(comment.end);
  }
  return result;
};

const hasWorkspacePresetOwner = (source: string): boolean => {
  const parsed = parseSync('modern.config.ts', source);
  let found = false;
  new Visitor({
    CallExpression(node) {
      if (node.callee.type !== 'Identifier' || node.callee.name !== 'presetUltramodernWorkspace') {
        return;
      }
      const [configuration, options] = node.arguments;
      if (configuration?.type !== 'ObjectExpression' || options?.type !== 'ObjectExpression') {
        return;
      }
      const properties = options.properties.flatMap((property) =>
        property.type === 'Property' && !property.computed ? [property] : [],
      );
      found ||=
        properties.some((property) => property.key.type === 'Identifier' && property.key.name === 'appId') &&
        properties.some(
          (property) =>
            property.key.type === 'Identifier' &&
            property.key.name === 'from' &&
            source.slice(property.value.start, property.value.end).replaceAll(/\s+/gu, '') === 'import.meta.url',
        );
    },
  }).visit(parsed.program);
  return parsed.errors.length === 0 && found;
};

const invokedShell = (command: string): string | undefined => {
  const { shell } = /^(?:sh|bash)\s+(?:\.\/)?(?<shell>[\w./-]+\.sh)(?:\s|$)/u.exec(command)?.groups ?? {};
  if (shell === undefined || shell.includes('..')) {
    return undefined;
  }
  return shell;
};
const cssDependencies = (cssFile: string, css: string, layoutFile: string, workspace: string): KnipModelEvidence[] => {
  const result: KnipModelEvidence[] = [];
  const withoutComments = css.replaceAll(/\/\*[\s\S]*?\*\//gu, (comment) => comment.replaceAll(/[^\n]/gu, ' '));
  for (const match of withoutComments.matchAll(/@import\s+(?:url\(\s*)?["'](?<specifier>[^"']+)["']/gu)) {
    const { specifier = '' } = match.groups ?? {};
    const target = packageName(specifier);
    if (target === undefined || target.length === 0) {
      continue;
    }
    result.push(
      at(cssFile, css, match.index, workspace, 'dependency', target, `CSS package import reached from ${layoutFile}`),
    );
  }
  return result;
};

export const workspaceDirectories = Effect.fn('QualityAudit.knipWorkspaces')(function* readModelWorkspaces(
  appRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspaces = ['.'];
  for (const directory of ['apps', 'verticals', 'packages', 'vendor']) {
    const location = path.join(appRoot, directory);
    if (!(yield* fs.exists(location))) {
      continue;
    }
    for (const name of yield* fs.readDirectory(location)) {
      if (yield* fs.exists(path.join(location, name, PACKAGE_MANIFEST))) {
        workspaces.push(`${directory}/${name}`);
      }
    }
  }
  return workspaces;
});

/** Model only source-backed runtime contracts; never execute a wrapper or vendor module. */
export const buildKnipRuntimeEvidence = Effect.fn('QualityAudit.buildKnipRuntimeEvidence')(
  function* buildRuntimeEvidence(appRoot: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const evidence: KnipModelEvidence[] = [];
    const read = Effect.fn('QualityAudit.readRuntimeModelFile')(function* readOptional(file: string) {
      return (yield* fs.exists(path.join(appRoot, file)))
        ? yield* fs.readFileString(path.join(appRoot, file))
        : undefined;
    });
    const rootScriptInvokes = Effect.fn('QualityAudit.rootScriptInvokes')(function* rootScriptInvokes(
      manifestText: string | undefined,
      frameworkCommand: string,
    ) {
      if (manifestText === undefined) {
        return false;
      }
      const manifest = yield* Schema.decodeUnknownEffect(Manifest)(manifestText);
      return Object.values(manifest.scripts ?? {}).some((script) =>
        script.split('&&').some((step) => {
          const command = step.trim();
          return command === frameworkCommand || command.startsWith(`${frameworkCommand} `);
        }),
      );
    });
    const shellEvidence = Effect.fn('QualityAudit.shellEvidence')(function* shellEvidence(
      command: string,
      prefix: string,
      workspace: string,
    ) {
      const shell = invokedShell(command);
      if (shell === undefined) {
        return;
      }
      const file = `${prefix}${shell}`;
      const source = yield* read(file);
      if (source === undefined) {
        return;
      }
      // This recognized wrapper explicitly changes from scripts/ to its package root.
      if (!source.includes(`cd "\${script_directory}/.."`) || !source.includes('dirname -- "$0"')) {
        return;
      }
      for (const match of source.matchAll(/^[ \t]*node[ \t]+(?<target>[\w./-]+\.[cm]?[jt]s)(?:[ \t]|$)/gmu)) {
        const { target } = match.groups ?? {};
        if (target !== undefined && !target.includes('..') && (yield* read(`${prefix}${target}`)) !== undefined) {
          evidence.push(
            at(
              file,
              source,
              match.index,
              workspace,
              'file',
              target,
              'Package script invokes shell wrapper; wrapper changes to package root and executes Node source',
            ),
          );
        }
      }
    });
    const explicitRstestConfigEvidence = Effect.fn('QualityAudit.explicitRstestConfigEvidence')(
      function* explicitRstestConfigEvidence(
        command: string,
        prefix: string,
        workspace: string,
        manifestFile: string,
        manifestText: string,
      ) {
        const target =
          /^rstest(?: run)? --config[= ](?<quote>['"]?)(?<config>[\w./-]+\.[cm]?[jt]s)\k<quote>(?: --project [\w-]+)?$/u.exec(
            command,
          )?.groups?.['config'];
        if (
          target === undefined ||
          target.startsWith('/') ||
          target.split('/').some((segment) => segment === '..' || segment.length === 0)
        ) {
          return;
        }
        const file = `${prefix}${target}`;
        if (!(yield* fs.exists(path.join(appRoot, file)))) {
          return;
        }
        const directory = yield* fs.realPath(path.join(appRoot, prefix));
        const resolved = yield* fs.realPath(path.join(appRoot, file));
        const relative = path.relative(directory, resolved);
        if (relative.startsWith('..') || path.isAbsolute(relative) || (yield* read(file)) === undefined) {
          return;
        }
        const offset = manifestText.indexOf(command);
        const reason = 'Package script invokes Rstest with this literal workspace configuration';
        evidence.push(
          at(manifestFile, manifestText, Math.max(0, offset), workspace, 'file', target, reason),
          at(manifestFile, manifestText, Math.max(0, offset), workspace, 'export', `${file}#default`, reason),
        );
      },
    );
    const testConsumerEvidence = Effect.fn('QualityAudit.testConsumerEvidence')(function* testConsumerEvidence(
      manifestFile: string,
      manifestText: string,
      commands: readonly string[],
      prefix: string,
      workspace: string,
    ) {
      // An explicit runner is a consumer only of its literal, contained configuration.
      for (const command of commands) {
        yield* explicitRstestConfigEvidence(command, prefix, workspace, manifestFile, manifestText);
      }
      // Rstest's default-config loader consumes default, not every named export.
      const config = `${prefix}rstest.config.ts`;
      if (
        commands.some((command) => /^rstest(?:\s|$)/u.test(command) && !/--config(?:\s|=)/u.test(command)) &&
        (yield* read(config)) !== undefined
      ) {
        evidence.push(
          at(
            manifestFile,
            manifestText,
            0,
            workspace,
            'file',
            'rstest.config.ts',
            'Package script invokes Rstest default configuration discovery',
          ),
          at(
            manifestFile,
            manifestText,
            0,
            workspace,
            'export',
            `${config}#default`,
            'Rstest default-config loader consumes the default export',
          ),
        );
      }
      const tsconfigFile = `${prefix}tsconfig.json`;
      const tsconfigText = yield* read(tsconfigFile);
      if (tsconfigText === undefined) {
        return;
      }
      const tsconfig = yield* parseTsconfig(tsconfigFile, tsconfigText);
      // Only the explicit directory inclusion contract is modeled here. Do not
      // turn all compiler inputs into roots or mark their exports as consumed.
      if (
        tsconfig.include?.includes('src') !== true ||
        tsconfig.exclude !== undefined ||
        tsconfig.files !== undefined ||
        !(yield* fs.exists(path.join(appRoot, prefix, 'src')))
      ) {
        return;
      }
      for (const name of yield* fs.readDirectory(path.join(appRoot, prefix, 'src'))) {
        if (name.endsWith('.type-test.ts')) {
          evidence.push(
            at(
              tsconfigFile,
              tsconfigText,
              0,
              workspace,
              'file',
              `src/${name}`,
              'TypeScript include src compiles this type-test module; exports remain audited',
            ),
          );
        }
      }
    });
    const cssEvidence = Effect.fn('QualityAudit.cssEvidence')(function* cssEvidence(
      extension: string,
      prefix: string,
      workspace: string,
    ) {
      const layoutFile = `${prefix}src/routes/layout.${extension}`;
      const layout = yield* read(layoutFile);
      if (layout === undefined) {
        return;
      }
      const parsed = parseSync(layoutFile, layout);
      if (parsed.errors.length > 0) {
        return;
      }
      for (const statement of parsed.program.body) {
        if (
          statement.type !== 'ImportDeclaration' ||
          !statement.source.value.endsWith('.css') ||
          !statement.source.value.startsWith('./')
        ) {
          continue;
        }
        const cssFile = path.join(prefix, 'src/routes', statement.source.value);
        const css = yield* read(cssFile);
        if (css !== undefined) {
          evidence.push(...cssDependencies(cssFile, css, layoutFile, workspace));
        }
      }
    });
    const federationEvidence = Effect.fn('QualityAudit.federationEvidence')(function* federationEvidence(
      prefix: string,
      workspace: string,
    ) {
      const federationFile = `${prefix}module-federation.config.ts`;
      const federation = uncomment(federationFile, yield* read(federationFile));
      if (
        federation?.includes("from '@modern-js/app-tools-extensions/config'") === true &&
        /resolveEffectTsrsCompiler\s*\(\s*\{\s*from:\s*import\.meta\.url\s*(?:,\s*)?\}\s*\)/u.test(federation)
      ) {
        const offset = federation.indexOf('resolveEffectTsrsCompiler');
        evidence.push(
          at(
            federationFile,
            federation,
            offset,
            workspace,
            'dependency',
            EFFECT_TSGO,
            'Framework DTS resolver resolves the Effect TSGo package from this configuration module',
          ),
        );
      }
    });
    // presetUltramodernWorkspace uploads a UI unit to Zephyr by resolving zephyr-rspack-plugin with
    // createRequire(from) at the unit's own config, so the unit's declaration is the consumed one.
    const workspacePresetEvidence = Effect.fn('QualityAudit.workspacePresetEvidence')(function* workspacePresetEvidence(
      prefix: string,
      workspace: string,
      manifest: typeof Manifest.Type,
    ) {
      const zephyr = 'zephyr-rspack-plugin';
      if (manifest.dependencies?.[zephyr] === undefined && manifest.devDependencies?.[zephyr] === undefined) {
        return;
      }
      const configFile = `${prefix}modern.config.ts`;
      const config = uncomment(configFile, yield* read(configFile));
      const preset = yield* read(
        `${prefix}node_modules/@modern-js/ultramodern-app-tools/dist/esm-node/native-composition/workspace-preset.mjs`,
      );
      if (
        config?.includes("from '@modern-js/ultramodern-app-tools'") === true &&
        hasWorkspacePresetOwner(config) &&
        preset?.includes('const require = createRequire(from);') === true &&
        preset.includes(`require('${zephyr}')`)
      ) {
        evidence.push(
          at(
            configFile,
            config,
            config.indexOf('presetUltramodernWorkspace('),
            workspace,
            'dependency',
            zephyr,
            'presetUltramodernWorkspace resolves the Zephyr upload plugin from this configuration module',
          ),
        );
      }
    });
    const zeropsEvidence = Effect.fn('QualityAudit.zeropsEvidence')(function* zeropsEvidence() {
      // Zerops buildCommands run from the repository root and explicitly cd into app.
      for (const file of ['zerops.yaml', 'zerops.yml']) {
        const source = yield* read(file);
        if (source === undefined) {
          continue;
        }
        for (const match of source.matchAll(/^[ \t]*-[ \t]+cd app && (?<command>.*)$/gmu)) {
          const command = match.groups?.['command'] ?? '';
          const target = /^(?:[A-Z_]+=\S+[ \t]+)*node[ \t]+(?<target>[\w./-]+\.[cm]?[jt]s)(?:[ \t]|$)/u.exec(command)
            ?.groups?.['target'];
          if (target !== undefined && !target.includes('..') && (yield* read(target)) !== undefined) {
            evidence.push(
              at(
                file,
                source,
                match.index,
                '.',
                'file',
                target,
                'Zerops build command changes to app and invokes this Node source',
              ),
            );
          }
        }
      }
    });
    const tsgoDocumentation = Effect.fn('QualityAudit.tsgoDocumentation')(function* tsgoDocumentation() {
      const readme = yield* read('node_modules/@effect/tsgo/README.md');
      const installedText = yield* read('node_modules/@effect/tsgo/package.json');
      const rootText = yield* read(PACKAGE_MANIFEST);
      if (readme === undefined || installedText === undefined || rootText === undefined) {
        return false;
      }
      const installed = yield* Schema.decodeUnknownEffect(InstalledPackage)(installedText);
      const root = yield* Schema.decodeUnknownEffect(Manifest)(rootText);
      const pinned = root.devDependencies?.[EFFECT_TSGO] ?? root.dependencies?.[EFFECT_TSGO];
      return installed.name === EFFECT_TSGO && pinned === installed.version && documentsBuiltInPlugin(readme);
    });
    const tsgoEvidence = Effect.fn('QualityAudit.tsgoEvidence')(function* tsgoEvidence() {
      const typecheckFile = PACKAGE_MANIFEST;
      const typecheck = yield* read(typecheckFile);
      const vendorTypecheck = yield* read(
        'node_modules/@modern-js/ultramodern-create/templates/workspace-scripts/ultramodern-typecheck.mjs',
      );
      const usesTsgo =
        (yield* rootScriptInvokes(typecheck, 'ultramodern-create ultramodern typecheck')) &&
        vendorTypecheck?.includes('resolveEffectTsgoCompiler({') === true &&
        vendorTypecheck.includes("from: pathToFileURL(join(workspaceRoot, 'package.json'))");
      if (usesTsgo && typecheck !== undefined) {
        evidence.push(
          at(
            typecheckFile,
            typecheck,
            typecheck.indexOf('ultramodern-create ultramodern typecheck'),
            '.',
            'dependency',
            EFFECT_TSGO,
            'Invoked framework typecheck resolves Effect TSGo from workspaceRoot/package.json',
          ),
        );
        const configFile = 'tsconfig.base.json';
        const configText = yield* read(configFile);
        if (configText !== undefined && (yield* tsgoDocumentation())) {
          const config = yield* parseTsconfig(configFile, configText);
          if (
            config.compilerOptions?.plugins?.some((plugin) => plugin.name === EFFECT_PLUGIN) === true &&
            config.compilerOptions.types?.some((name) => packageName(name) === EFFECT_PLUGIN) !== true
          ) {
            const match = /"name"\s*:\s*"@effect\/language-service"/u.exec(configText);
            if (match !== null) {
              evidence.push({
                ...at(
                  configFile,
                  configText,
                  match.index + match[0].indexOf('@effect'),
                  '.',
                  'compiler-option',
                  EFFECT_PLUGIN,
                  'Effect TSGo built-in plugin configuration namespace',
                ),
                anchor: typecheckFile,
                resolved: 'node_modules/@effect/tsgo/README.md',
              });
            }
          }
        }
      }
    });
    const readinessEvidence = Effect.fn('QualityAudit.readinessEvidence')(function* readinessEvidence() {
      const readinessFile = PACKAGE_MANIFEST;
      const readiness = yield* read(readinessFile);
      const vendorFile =
        'node_modules/@modern-js/ultramodern-create/templates/workspace-scripts/ultramodern-performance-readiness.mjs';
      const vendor = yield* read(vendorFile);
      if (
        (yield* rootScriptInvokes(readiness, 'ultramodern-create ultramodern performance-readiness')) &&
        vendor?.includes('pathToFileURL(path.join(root, configPath)).href') === true &&
        vendor.includes('import(moduleUrl)')
      ) {
        const match = /const configPath = '(?<target>[^']+)'/u.exec(vendor);
        if (match === null) {
          return;
        }
        const [, target] = match;
        if (target !== undefined && !target.includes('..') && (yield* read(target)) !== undefined) {
          evidence.push(
            at(
              vendorFile,
              vendor,
              match.index,
              '.',
              'file',
              target,
              `Invoked by ${readinessFile}; installed framework imports this exact configPath`,
            ),
          );
          if (vendor.includes('module.default ?? {}')) {
            evidence.push(
              at(
                vendorFile,
                vendor,
                vendor.indexOf('module.default ?? {}'),
                '.',
                'export',
                `${target}#default`,
                'Installed framework loader reads the imported configuration default export',
              ),
            );
          }
        }
      }
    });
    const lefthookEvidence = Effect.fn('QualityAudit.lefthookEvidence')(function* lefthookEvidence() {
      // Git hooks are repository-wide, so their config lives at the git root above the app workspace.
      const file = '../lefthook.yml';
      const source = yield* read(file);
      if (source === undefined) {
        return;
      }
      for (const match of source.matchAll(/^(?:pre-commit|pre-push):\r?\n(?<body>(?:^[ \t].*(?:\r?\n|$))*)/gmu)) {
        const { body = '' } = match.groups ?? {};
        const lines = body.split('\n');
        if (
          lines.some((line) => ['commands:', 'jobs:'].includes(line.trim())) &&
          lines.some((line) => /^run:[ \t]+\S.+$/u.test(line.trimStart().replace(/^-[ \t]*/u, '')))
        ) {
          evidence.push(
            at(
              file,
              source,
              match.index,
              '.',
              'dependency',
              'lefthook',
              'Configured optional Lefthook tool; this configuration does not establish hook activation or enforcement',
            ),
          );
        }
      }
    });
    // The installed generator owns the framework cohort a generated workspace
    // must declare. Read the emitted contract as source; never execute it.
    const cohortPackages = Effect.fn('QualityAudit.cohortPackages')(function* cohortPackages() {
      const source = yield* read('node_modules/@modern-js/ultramodern-create/release-cohort.json');
      if (source === undefined) {
        return [];
      }
      const cohort = yield* Schema.decodeUnknownEffect(ReleaseCohort)(source);
      return cohort.packages.map((item) => item.sourceName);
    });
    // The delegated `validate` command rejects a root that drops these, so they
    // are required workspace dependencies even though no repository source imports them.
    const buildFacadeEvidence = Effect.fn('QualityAudit.buildFacadeEvidence')(function* buildFacadeEvidence(
      contractText: string,
      app: ContractApp,
    ) {
      const unitId = app.deliveryUnit?.unitId;
      if (unitId === undefined) {
        return;
      }
      const file = `${app.path}/shared/ultramodern-build.ts`;
      const source = uncomment(file, yield* read(file));
      if (source === undefined) {
        return;
      }
      evidence.push(
        contractFact(
          contractText,
          app.path,
          '.',
          'file',
          file,
          `Workspace contract declares delivery unit ${unitId}; the framework build reads this build-identity facade`,
        ),
      );
      for (const name of declaredNames(source, BUILD_FACADE_EXPORTS)) {
        evidence.push(
          contractFact(
            contractText,
            app.path,
            '.',
            'export',
            `${file}#${name}`,
            `Framework build-identity facade export for the declared delivery unit ${unitId}`,
          ),
        );
      }
    });
    const routeManifestEvidence = Effect.fn('QualityAudit.routeManifestEvidence')(function* routeManifestEvidence(
      contractText: string,
      app: ContractApp,
    ) {
      const file = `${app.path}/src/routes/ultramodern-route-metadata.ts`;
      const source = uncomment(file, yield* read(file));
      if (source === undefined) {
        return;
      }
      for (const name of declaredNames(source, ROUTE_MANIFEST_EXPORTS)) {
        evidence.push(
          contractFact(
            contractText,
            app.path,
            '.',
            'export',
            `${file}#${name}`,
            'Generated route manifest surface owned by the framework route generator',
          ),
        );
      }
    });
    // Under the isolated store an aliased framework package resolves its own
    // cohort siblings from the workspace root, so the root must declare them.
    const rootCohortEvidence = (contractText: string, root: typeof Manifest.Type, cohort: readonly string[]) => {
      for (const name of declaredCohort(root, cohort)) {
        evidence.push(
          contractFact(
            contractText,
            WORKSPACE_CONTRACT,
            '.',
            'dependency',
            name,
            `Installed framework packages resolve the aliased cohort package ${name} from the workspace root`,
          ),
        );
      }
    };
    // A patched dependency only keeps its patched identity while the declaring
    // manifest pins the exact version pnpm patches.
    const patchedRootEvidence = Effect.fn('QualityAudit.patchedRootEvidence')(function* patchedRootEvidence(
      contractText: string,
      root: typeof Manifest.Type,
    ) {
      const workspaceYaml = yield* read('pnpm-workspace.yaml');
      if (workspaceYaml === undefined) {
        return;
      }
      for (const name of pinnedPatchedDependencies(root, patchedSpecifiers(workspaceYaml))) {
        evidence.push(
          contractFact(
            contractText,
            WORKSPACE_CONTRACT,
            '.',
            'dependency',
            name,
            `pnpm-workspace patchedDependencies pins ${name}; the root declaration keeps that patched identity resolvable`,
          ),
        );
      }
    });
    const cohortEvidence = Effect.fn('QualityAudit.cohortEvidence')(function* cohortEvidence(
      contractText: string,
      app: ContractApp,
      cohort: readonly string[],
    ) {
      const manifestText = yield* read(`${app.path}/package.json`);
      if (manifestText === undefined) {
        return;
      }
      const manifest = yield* Schema.decodeUnknownEffect(Manifest)(manifestText);
      for (const name of declaredCohort(manifest, cohort)) {
        evidence.push(
          contractFact(
            contractText,
            app.path,
            app.path,
            'dependency',
            name,
            `Installed ${GENERATOR_PACKAGE} declares this framework cohort dependency for the contracted workspace app`,
          ),
        );
      }
    });
    // The framework command owns workspace validation, so the declared workspace
    // contract — not a repository validator implementation — is the evidence.
    const workspaceContractEvidence = Effect.fn('QualityAudit.workspaceContractEvidence')(
      function* workspaceContractEvidence() {
        const contractText = yield* read(WORKSPACE_CONTRACT);
        if (contractText === undefined) {
          return;
        }
        const contract = yield* Schema.decodeUnknownEffect(WorkspaceContract)(contractText);
        const cohort = yield* cohortPackages();
        const rootManifest = yield* Schema.decodeUnknownEffect(Manifest)(
          yield* fs.readFileString(path.join(appRoot, PACKAGE_MANIFEST)),
        );
        rootCohortEvidence(contractText, rootManifest, cohort);
        yield* patchedRootEvidence(contractText, rootManifest);
        for (const app of [contract.shell, ...contract.verticals]) {
          if (!isContainedDirectory(app.path)) {
            continue;
          }
          yield* buildFacadeEvidence(contractText, app);
          yield* routeManifestEvidence(contractText, app);
          yield* cohortEvidence(contractText, app, cohort);
        }
      },
    );
    const workspaces = yield* workspaceDirectories(appRoot);
    evidence.push(...(yield* producerHostEvidence(appRoot, workspaces)));
    for (const workspace of workspaces) {
      const prefix = workspace === '.' ? '' : `${workspace}/`;
      const manifestFile = `${prefix}package.json`;
      const manifestText = yield* read(manifestFile);
      if (manifestText === undefined) {
        continue;
      }
      const manifest = yield* Schema.decodeUnknownEffect(Manifest)(manifestText);
      const commands = Object.values(manifest.scripts ?? {});
      yield* testConsumerEvidence(manifestFile, manifestText, commands, prefix, workspace);
      for (const command of commands) {
        yield* shellEvidence(command, prefix, workspace);
      }
      for (const extension of ['tsx', 'ts', 'jsx', 'js']) {
        yield* cssEvidence(extension, prefix, workspace);
      }
      yield* federationEvidence(prefix, workspace);
      yield* workspacePresetEvidence(prefix, workspace, manifest);
    }
    yield* zeropsEvidence();
    yield* tsgoEvidence();
    yield* readinessEvidence();
    yield* lefthookEvidence();
    yield* workspaceContractEvidence();
    return evidence;
  },
);
