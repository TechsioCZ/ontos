// #1801 part B: one projection per graph kind, never unioned into a "runtime" graph.
// Run from app/ on a clean checkout: `node docs/evidence/1773/1801-dependency-graphs.mjs <pin>...`
// Each <pin> is a Git revision whose manifests give the package graphs; every other graph is read
// from the checkout. DEP_ROOT may name another installed app/ with the same lockfile.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire, registerHooks, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.cwd();
const dependencyRoot = process.env.DEP_ROOT ?? root;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const sorted = (values) => [...values].toSorted();

const workspaceGroups = ['apps', 'verticals', 'packages'];
const workspace = new Map();
for (const group of workspaceGroups) {
  for (const name of readdirSync(path.join(root, group))) {
    const manifest = path.join(root, group, name, 'package.json');
    if (existsSync(manifest)) {
      const json = JSON.parse(readFileSync(manifest, 'utf8'));
      workspace.set(json.name, { directory: `${group}/${name}`, json });
    }
  }
}

const exportTarget = (name, subpath) => {
  const entry = workspace.get(name);
  const key = subpath ? `.${subpath}` : '.';
  let target = entry?.json.exports?.[key];
  if (target === undefined) {
    for (const [pattern, value] of Object.entries(entry?.json.exports ?? {})) {
      const [head, tail] = pattern.split('*');
      if (tail !== undefined && key.startsWith(head) && key.endsWith(tail)) {
        target = JSON.parse(JSON.stringify(value).replaceAll('*', key.slice(head.length, key.length - tail.length)));
      }
    }
  }
  while (target && typeof target === 'object') {
    target = target.node ?? target.import ?? target.default ?? Object.values(target)[0];
  }
  return target ? path.join(entry.directory, target) : undefined;
};

/** Tarjan: strongly connected components with more than one node. */
const components = (edges) => {
  const next = new Map();
  for (const [from, to] of edges) {
    next.set(from, [...(next.get(from) ?? []), to]);
  }
  const index = new Map();
  const low = new Map();
  const stack = [];
  const open = new Set();
  const found = [];
  const visit = (node) => {
    index.set(node, index.size);
    low.set(node, index.get(node));
    stack.push(node);
    open.add(node);
    for (const target of next.get(node) ?? []) {
      if (!index.has(target)) {
        visit(target);
        low.set(node, Math.min(low.get(node), low.get(target)));
      } else if (open.has(target)) {
        low.set(node, Math.min(low.get(node), index.get(target)));
      }
    }
    if (low.get(node) === index.get(node)) {
      const members = stack.splice(stack.indexOf(node));
      members.forEach((member) => open.delete(member));
      if (members.length > 1) {
        found.push(sorted(members));
      }
    }
  };
  for (const node of sorted(next.keys())) {
    if (!index.has(node)) {
      visit(node);
    }
  }
  return found.toSorted((a, b) => b.length - a.length);
};

// 1 and 2: package.prod and package.prod+dev.
const packageGraphs = (revision) => {
  const prefix = git('rev-parse', '--show-prefix').trim();
  const files = git('ls-tree', '-r', '--name-only', revision, '--', ...workspaceGroups)
    .split('\n')
    .filter((file) => /^(apps|verticals|packages)\/[^/]+\/package\.json$/u.test(file));
  const manifests = files.map((file) => JSON.parse(git('show', `${revision}:${prefix}${file}`)));
  const names = new Set(manifests.map(({ name }) => name));
  const edgesOf = (fields) =>
    manifests.flatMap((manifest) =>
      sorted(
        new Set(fields.flatMap((field) => Object.keys(manifest[field] ?? {})).filter((name) => names.has(name))),
      ).map((name) => [manifest.name, name]),
    );
  const production = edgesOf(['dependencies', 'peerDependencies', 'optionalDependencies']);
  const development = edgesOf(['devDependencies']);
  const productionKeys = new Set(production.map(String));
  const devOnly = development.filter((edge) => !productionKeys.has(String(edge)));
  const cart = ([from, to]) =>
    [from, to].includes('@app/commerce-cart') &&
    [from, to].some((name) => name.startsWith('@app/commerce-customer-context'));
  return {
    revision: git('rev-parse', revision).trim(),
    packages: names.size,
    declarations: Object.fromEntries(
      ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies'].map((field) => [
        field,
        manifests.reduce(
          (sum, manifest) => sum + Object.keys(manifest[field] ?? {}).filter((name) => names.has(name)).length,
          0,
        ),
      ]),
    ),
    production: { edges: production.length, components: components(production) },
    development: { edges: devOnly.length, components: components(devOnly) },
    productionAndDevelopment: {
      edges: production.length + devOnly.length,
      components: components([...production, ...devOnly]),
    },
    cartEdges: { production: production.filter(cart), development: devOnly.filter(cart) },
  };
};

// 3: source imports, classified value or type.
const ts = (() => {
  const store = path.join(dependencyRoot, 'node_modules/.pnpm');
  const version = sorted(readdirSync(store).filter((name) => /^typescript@6\./u.test(name))).at(-1);
  return createRequire(import.meta.url)(path.join(store, version, 'node_modules/typescript'));
})();
const walk = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) {
      return ['node_modules', 'dist', 'tests', 'scripts', '.cache', '.codex'].includes(entry.name) ||
        entry.name.startsWith('modern-')
        ? []
        : walk(path.join(directory, entry.name));
    }
    return /\.(?:ts|tsx|mts)$/u.test(entry.name) && !/\.(?:d|test|spec|config)\.(?:ts|tsx|mts)$/u.test(entry.name)
      ? [path.join(directory, entry.name)]
      : [];
  });
const owner = (file) => {
  const directory = path.relative(root, file).split(path.sep).slice(0, 2).join('/');
  return [...workspace].find(([, entry]) => entry.directory === directory)?.[0];
};
const resolveFile = (from, specifier) => {
  if (specifier.startsWith('.')) {
    const base = path.resolve(path.dirname(from), specifier);
    return [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')].find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    );
  }
  const match = /^(@app\/[^/]+)(\/.*)?$/u.exec(specifier);
  const target = match && exportTarget(match[1], match[2]);
  return target ? path.join(root, target) : undefined;
};
const isTypeOnly = (statement) => {
  if (ts.isImportDeclaration(statement)) {
    const clause = statement.importClause;
    if (!clause) {
      return false;
    }
    // verbatimModuleSyntax: `import { type A }` still evaluates the module, `import type` does not.
    return clause.isTypeOnly;
  }
  return statement.isTypeOnly;
};
const imports = new Map();
const importsOf = (file) => {
  if (!imports.has(file)) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const found = [];
    const visit = (node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        found.push({ specifier: node.moduleSpecifier.text, kind: isTypeOnly(node) ? 'type' : 'value' });
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        found.push({ specifier: node.argument.literal.text, kind: 'type' });
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        found.push({ specifier: node.arguments[0].text, kind: 'dynamic' });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    imports.set(
      file,
      found.map((entry) => ({ ...entry, target: resolveFile(file, entry.specifier) })),
    );
  }
  return imports.get(file);
};

const sourceGraph = () => {
  const files = [...workspace.values()].flatMap(({ directory }) => walk(path.join(root, directory)));
  const occurrences = files.flatMap((file) =>
    importsOf(file)
      .filter(({ specifier, target }) => specifier.startsWith('@app/') || (target && owner(target) !== owner(file)))
      .map((entry) => ({
        ...entry,
        file: path.relative(root, file),
        from: owner(file),
        to: entry.target && owner(entry.target),
      }))
      .filter(({ from, to }) => to !== from),
  );
  const edgesOf = (kinds) => [
    ...new Map(
      occurrences
        .filter(({ kind, to }) => to && kinds.includes(kind))
        .map(({ from, to }) => [`${from} ${to}`, [from, to]]),
    ).values(),
  ];
  const valueFileEdges = files.flatMap((file) =>
    importsOf(file)
      .filter(({ kind, target }) => kind === 'value' && target)
      .map(({ target }) => [path.relative(root, file), path.relative(root, target)]),
  );
  return {
    files: files.length,
    value: { packageEdges: edgesOf(['value']).length, components: components(edgesOf(['value'])) },
    valueAndType: {
      packageEdges: edgesOf(['value', 'type']).length,
      components: components(edgesOf(['value', 'type'])),
    },
    typeOnlyPackageEdges:
      edgesOf(['type']).length -
      edgesOf(['type']).filter((edge) => new Set(edgesOf(['value']).map(String)).has(String(edge))).length,
    dynamicOccurrences: occurrences
      .filter(({ kind }) => kind === 'dynamic')
      .map(({ file, specifier }) => ({ file, specifier })),
    relativeImportsIntoAnotherPackage: occurrences
      .filter(({ specifier }) => specifier.startsWith('.'))
      .map(({ file, specifier }) => ({ file, specifier })),
    unexportedSpecifiers: occurrences
      .filter(({ specifier, to }) => specifier.startsWith('@app/') && !to)
      .map(({ file, specifier }) => ({ file, specifier })),
    valueFileCyclesAcrossPackages: components(valueFileEdges).filter(
      (members) => new Set(members.map((member) => member.split('/').slice(0, 2).join('/'))).size > 1,
    ),
    cartOccurrences: occurrences
      .filter(
        ({ from, to }) =>
          to &&
          [from, to].includes('@app/commerce-cart') &&
          [from, to].some((name) => name.startsWith('@app/commerce-customer-context')),
      )
      .map(({ file, specifier, kind }) => ({ file, specifier, kind })),
  };
};

// 4: Effect init, as the value-import closure of each server entrypoint.
const effectInitGraph = () => {
  const entries = [...workspace].flatMap(([name, { directory, json }]) =>
    [
      ['api', path.join(root, directory, 'api/index.ts')],
      ['outbox-worker-host', exportTarget(name, '/outbox-worker-host')],
    ].flatMap(([kind, file]) =>
      file && existsSync(path.resolve(root, file)) && json ? [{ name, kind, file: path.resolve(root, file) }] : [],
    ),
  );
  return entries.map(({ name, kind, file }) => {
    const reached = new Set([file]);
    const queue = [file];
    while (queue.length > 0) {
      for (const { kind: importKind, target } of importsOf(queue.pop())) {
        if (importKind === 'value' && target && /\.(?:ts|tsx|mts)$/u.test(target) && !reached.has(target)) {
          reached.add(target);
          queue.push(target);
        }
      }
    }
    const foreign = [...reached].filter((target) => owner(target) !== name);
    return {
      entrypoint: `${name}:${kind}`,
      foreignBusinessOwners: sorted(
        new Set(foreign.filter((target) => path.relative(root, target).startsWith('verticals/')).map(owner)),
      ),
      // Folders of another business owner's `src/` that module initialisation evaluates.
      foreignSourceFolders: sorted(
        new Set(
          foreign.flatMap(
            (target) => /^verticals\/[^/]+\/src\/([^/]+)\//u.exec(path.relative(root, target))?.[1] ?? [],
          ),
        ),
      ),
    };
  });
};

// 5 and 6: declared operation requirements and intrinsic requirements, from the evaluated manifests.
const registerManifestHooks = () =>
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const match = /^(@app\/[^/]+)(\/.*)?$/u.exec(specifier);
      if (match && workspace.has(match[1])) {
        const target = exportTarget(match[1], match[2]);
        if (target) {
          return { url: pathToFileURL(path.join(root, target)).href, shortCircuit: true };
        }
      }
      if (
        dependencyRoot !== root &&
        !/^(?:\.|node:|file:)/u.test(specifier) &&
        context.parentURL?.startsWith(pathToFileURL(root).href)
      ) {
        const parentURL = pathToFileURL(
          path.join(dependencyRoot, path.relative(root, fileURLToPath(context.parentURL))),
        ).href;
        return nextResolve(specifier, { ...context, parentURL });
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.endsWith('.tsx')) {
        // Components are never rendered here; manifests only check that a referenced export is callable.
        const text = readFileSync(new URL(url), 'utf8');
        const names = new Set(
          [...text.matchAll(/^export (?:async )?(?:const|function|class) (\w+)/gmu)].map((match) => match[1]),
        );
        for (const match of text.matchAll(/^export \{([^}]*)\}/gmu)) {
          for (const part of match[1].split(',')) {
            const alias = part
              .trim()
              .split(/\s+as\s+/u)
              .at(-1);
            if (alias && alias !== 'default' && !alias.startsWith('type ')) {
              names.add(alias);
            }
          }
        }
        const source = `${[...names].map((name) => `export function ${name}(){}`).join('\n')}\nexport default function Stub(){}`;
        return { format: 'module', source, shortCircuit: true };
      }
      if (url.endsWith('/shared/ultramodern-build.ts')) {
        const text = readFileSync(new URL(url), 'utf8').replace(
          /^import (\w+) = require\(('[^']+\.json')\);/mu,
          "import $1 from $2 with { type: 'json' };",
        );
        return { format: 'module', source: stripTypeScriptTypes(text), shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });

const manifestGraphs = async () => {
  registerManifestHooks();
  const manifests = [];
  for (const [name, { directory }] of [...workspace].toSorted(([a], [b]) => a.localeCompare(b))) {
    const file = path.join(root, directory, 'vertical.manifest.ts');
    if (existsSync(file)) {
      const exported = Object.values(await import(pathToFileURL(file).href)).find((value) => value?.publicSurface);
      manifests.push({ name, manifest: exported });
    }
  }
  const moduleIds = new Set(manifests.map(({ manifest }) => manifest.module.id));
  const operations = manifests.flatMap(({ manifest }) =>
    (manifest.requirements?.operations ?? []).map((requirement) => ({
      consumer: manifest.module.id,
      entrypointKey: requirement.entrypointKey,
      condition: requirement.condition,
      provider: requirement.provider.moduleId,
      providerEntrypointKey: requirement.provider.entrypointKey,
    })),
  );
  const pairs = [
    ...new Map(
      operations
        .filter(({ consumer, provider }) => consumer !== provider && moduleIds.has(provider))
        .map(({ consumer, provider }) => [`${consumer} ${provider}`, [consumer, provider]]),
    ).values(),
  ];
  const pairKeys = new Set(pairs.map(String));
  const intrinsic = manifests.flatMap(({ manifest }) =>
    (manifest.requirements?.intrinsic ?? []).map(({ moduleId }) => [manifest.module.id, moduleId]),
  );
  return {
    operationCall: {
      manifests: manifests.length,
      requirements: operations.length,
      moduleDirections: pairs.length,
      components: components(pairs),
      reciprocalModulePairs: sorted(
        pairs.filter(([from, to]) => from < to && pairKeys.has(String([to, from]))).map(([a, b]) => `${a} <-> ${b}`),
      ),
      declarations: sorted(
        operations.map(
          (entry) => `${entry.consumer} ${entry.entrypointKey} [${entry.condition}] -> ${entry.providerEntrypointKey}`,
        ),
      ),
      registeredWorkloadCalls: manifests.reduce(
        (sum, { manifest }) => sum + (manifest.registeredWorkloadCalls?.length ?? 0),
        0,
      ),
      directions: sorted(pairs.map(([from, to]) => `${from} -> ${to}`)),
    },
    intrinsicActivation: { manifests: manifests.length, edges: intrinsic, components: components(intrinsic) },
  };
};

// 7: outbox producer -> consuming owner, from the generated worker headers.
const outboxGraph = () => {
  const workers = [...workspace.values()].flatMap(({ directory }) => {
    const folder = path.join(root, directory, 'src/workers');
    return existsSync(folder)
      ? walk(folder).flatMap((file) => {
          const text = readFileSync(file, 'utf8');
          const header = (key) => new RegExp(`^// @ontos-outbox-worker-${key} (.+)$`, 'mu').exec(text)?.[1];
          return header('key')
            ? [{ worker: header('key'), owner: header('owner'), producer: header('producer'), topic: header('topic') }]
            : [];
        })
      : [];
  });
  const cross = workers.filter(({ owner: consumer, producer }) => consumer !== producer);
  return {
    workers: workers.length,
    ownerLocal: workers.length - cross.length,
    crossOwner: cross,
    components: components(cross.map(({ owner: consumer, producer }) => [producer, consumer])),
  };
};

// 8: release admission inputs. This is candidate admission, not a module-to-module graph.
const releaseAdmission = () => ({
  reviewedIntent: JSON.parse(
    readFileSync(path.join(root, 'topology/application-release-intent.json'), 'utf8'),
  ).modules.map(({ appId }) => appId),
});

const pins = process.argv.slice(2);
const result = {
  schemaVersion: 1,
  checkout: git('log', '-1', '--format=%H', '--', ...workspaceGroups, 'topology').trim(),
  packageGraphs: (pins.length > 0 ? pins : ['HEAD']).map(packageGraphs),
  sourceImports: sourceGraph(),
  effectInit: effectInitGraph(),
  ...(await manifestGraphs()),
  outbox: outboxGraph(),
  releaseAdmission: releaseAdmission(),
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
