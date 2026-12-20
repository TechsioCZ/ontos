import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { Array as EffectArray, Effect, Order, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parseSync, Visitor } from 'oxc-parser';
import { parse } from 'yaml';

import {
  privacyDispatchConsumerOfWorker,
  privacyDispatchConsumers,
} from '../../packages/shared-contracts/src/privacy-dispatch-consumers.ts';
import { ApplicationReleaseIntentSchema, selectApplicationReleaseUnits } from '../application-release-intent.mts';
import { OWNER_RUNTIME_CONFIGURATIONS } from '../ops/owner-runtime-configuration.mts';
import { REVIEWED_REGISTERED_WORKLOAD_CALLS } from '../registered-workload-callers.mts';

/**
 * E21 (#1392): Communications is optional. Lean Core, staff Auth and unrelated compositions neither depend on it nor
 * need its database, templates or provider configuration (ADR-0022).
 */
const appRoot = path.resolve(import.meta.dirname, '../..');
const COMMUNICATIONS_PACKAGE = '@app/communications';
const COMMUNICATIONS_CONTRACTS_PACKAGE = '@app/communications-contracts';
const COMMUNICATIONS_APP_ID = 'communications';
const SHELL_APP_ID = 'shell-super-app';
const EMAIL_DELIVERY_PACKAGE = '@app/email-delivery';
/** The demo's committed-state mail dispatcher, its transports and receipts, built on the transport above. */
const EMAIL_DISPATCH_PACKAGE = '@app/email-dispatch';
const MESSAGING_ADAPTER_PACKAGE = '@app/messaging-adapter';
const COMMUNICATIONS_DIRECTORY = 'verticals/communications';

const ManifestSchema = Schema.Struct({
  dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  name: Schema.String,
  optionalDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const readManifest = (directory: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(
    readFileSync(path.join(appRoot, directory, 'package.json'), 'utf-8'),
  );
const WORKSPACE_PARENTS = ['apps', 'packages', 'verticals'] as const;
const workspaceDirectories = (parent: (typeof WORKSPACE_PARENTS)[number]) =>
  readdirSync(path.join(appRoot, parent), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `${parent}/${entry.name}`)
    .filter((directory) => {
      try {
        readManifest(directory);
        return true;
      } catch {
        return false;
      }
    });
const declaredDependencies = (directory: string) => {
  const manifest = readManifest(directory);
  return new Set(
    [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies].flatMap(
      (group) => Object.keys(group ?? {}),
    ),
  );
};

const sourceFiles = (directory: string): readonly string[] =>
  readdirSync(path.join(appRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    if (['dist', 'dist-cloudflare', 'node_modules', '.output'].includes(entry.name)) {
      return [];
    }
    // The module-contract generator bundles into transient directories that other tests may delete mid-scan.
    if (entry.name.startsWith('.ontos-contract-')) {
      return [];
    }
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      return sourceFiles(relative);
    }
    return /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u.test(entry.name) ? [relative] : [];
  });
const QUOTES = ["'", '"', '`'] as const;
const mentionsSpecifier = (source: string, specifier: string) =>
  QUOTES.some(
    (quote) => source.includes([quote, specifier, quote].join('')) || source.includes([quote, specifier, '/'].join('')),
  );
const importsOf = (directory: string, specifier: string) =>
  sourceFiles(directory).filter((file) =>
    mentionsSpecifier(readFileSync(path.join(appRoot, file), 'utf-8'), specifier),
  );

const SHELL_DIRECTORY = 'apps/shell-super-app';
const leanCoreAndStaffDirectories = ['packages/core-runtime', 'packages/gateway-principal-verifier', SHELL_DIRECTORY];

it('keeps Core and Shell free of Communications and retains only the demo staff mail provider', () => {
  for (const directory of leanCoreAndStaffDirectories) {
    const dependencies = declaredDependencies(directory);
    expect([directory, dependencies.has(COMMUNICATIONS_PACKAGE)]).toEqual([directory, false]);
    expect([directory, dependencies.has(COMMUNICATIONS_CONTRACTS_PACKAGE)]).toEqual([directory, false]);
    // Demo's staff e-mail API predates Communications and remains Shell-owned, over the demo dispatch package.
    expect([directory, dependencies.has(EMAIL_DELIVERY_PACKAGE)]).toEqual([directory, false]);
    expect([directory, dependencies.has(EMAIL_DISPATCH_PACKAGE)]).toEqual([directory, directory === SHELL_DIRECTORY]);
    expect([directory, dependencies.has(MESSAGING_ADAPTER_PACKAGE)]).toEqual([directory, false]);
  }
});

it('never imports Communications source from Core or Shell and pins demo staff mail imports', () => {
  for (const directory of leanCoreAndStaffDirectories) {
    expect(importsOf(directory, COMMUNICATIONS_PACKAGE)).toEqual([]);
    expect(importsOf(directory, COMMUNICATIONS_CONTRACTS_PACKAGE)).toEqual([]);
    expect(importsOf(directory, EMAIL_DELIVERY_PACKAGE)).toEqual([]);
    expect(importsOf(directory, EMAIL_DISPATCH_PACKAGE).toSorted()).toEqual(
      directory === SHELL_DIRECTORY
        ? [
            'apps/shell-super-app/api/email/http-error-seam.ts',
            'apps/shell-super-app/api/email/transport.ts',
            'apps/shell-super-app/api/index.ts',
            'apps/shell-super-app/shared/browser-api.ts',
            'apps/shell-super-app/tests/unit/email-transport.test.ts',
          ]
        : [],
    );
    expect(importsOf(directory, MESSAGING_ADAPTER_PACKAGE)).toEqual([]);
  }
});

/**
 * No workspace package other than the Communications deployment itself depends on the private deployment package
 * `@app/communications`: a module reaches Communications only through the schema-only, Communications-owned contracts package
 * (`@app/communications-contracts`), never through another module package. Two relationships are reviewed, and each may name
 * only its own published subpaths of that contracts package:
 *
 * - Privacy's owner inventory asks Communications for owner coverage through the published Owner Coverage contract and its
 *   owner execution receipt Read for a dispatched Privacy Measure (#1410);
 * - Commerce Customer Context's own Portal Auth source worker submits each committed request to the public
 *   `submit-communication-request` Action through its published client, and only the worker's gateway names that client
 *   (#1406 D1): Communications admits a request only from the source module's own Outbox Worker.
 *
 * Neither names the deployment package, the email provider, or any Communications source.
 */
const REVIEWED_PRIVACY_DEPENDENT = 'verticals/privacy';
const PUBLISHED_OWNER_COVERAGE_DESCRIPTOR = '/privacy-owner-coverage';
const PUBLISHED_OWNER_RECEIPT_CLIENT = '/privacy-owner-execution-outcome/client';
const PUBLISHED_PRIVACY_PRODUCTION_SUBPATHS = [
  PUBLISHED_OWNER_COVERAGE_DESCRIPTOR,
  PUBLISHED_OWNER_RECEIPT_CLIENT,
] as const;
const PUBLISHED_PRIVACY_TEST_SUBPATHS = [
  ...PUBLISHED_PRIVACY_PRODUCTION_SUBPATHS,
  '/privacy-owner/coverage',
  '/privacy-owner/inventory',
  '/privacy-owner/outcome',
] as const;
const REVIEWED_SOURCE_WORKER_DEPENDENT = 'verticals/commerce-customer-context';
const PUBLISHED_REQUEST_CONTRACT = '/communication-request';
const PUBLISHED_SUBMIT_REQUEST_CLIENT = '/submit-communication-request/client';
// the enrollment replay reads the outcome of its own request through the published, schema-only outcome Read (#1406 T3-16)
const PUBLISHED_OUTCOME_FEED_CONTRACT = '/communication-outcome-feed';
const PUBLISHED_COMMUNICATION_HISTORY_CONTRACT = '/communication-history';
const SOURCE_WORKER_GATEWAY = `${REVIEWED_SOURCE_WORKER_DEPENDENT}/src/workers/portal-auth-communication-source-gateway.ts`;
// the invitation outcome observer asks the outcome Read of its own request through the published feed client (#1405 HR-12)
const PUBLISHED_OUTCOME_FEED_CLIENT = '/communication-outcome-feed/client';
const INVITATION_OUTCOME_GATEWAY = `${REVIEWED_SOURCE_WORKER_DEPENDENT}/src/workers/invitation-communication-outcome-gateway.ts`;
const SPECIFIER_SUBPATH = String.raw`(?<subpath>(?:\/[A-Za-z0-9_./-]*)?)`;
const COMMUNICATIONS_SPECIFIER = /['"`]@app\/communications(?<subpath>(?:\/[A-Za-z0-9_./-]*)?)['"`]/gu;
const COMMUNICATIONS_CONTRACTS_SPECIFIER = new RegExp(
  `['"\`]@app\\/communications-contracts${SPECIFIER_SUBPATH}['"\`]`,
  'gu',
);

/** Subpaths of a package a source names (empty for the bare package) that are not in the allowed set. */
const unpublishedSubpaths = (specifier: RegExp, source: string, allowed: readonly string[]) => {
  const published = new Set(allowed);
  return [...source.matchAll(specifier)]
    .map((match) => match.groups?.['subpath'] ?? '')
    .filter((subpath) => !published.has(subpath));
};
const unpublishedUses = (specifier: RegExp, directory: string, allowed: readonly string[]) =>
  sourceFiles(directory).filter(
    (file) => unpublishedSubpaths(specifier, readFileSync(path.join(appRoot, file), 'utf-8'), allowed).length > 0,
  );

it('lets no other workspace package depend on the private Communications deployment package', () => {
  const workspace = WORKSPACE_PARENTS.flatMap((parent) => workspaceDirectories(parent));
  const dependents = workspace.filter(
    (directory) =>
      directory !== COMMUNICATIONS_DIRECTORY && declaredDependencies(directory).has(COMMUNICATIONS_PACKAGE),
  );
  // The deployment package is private to its owner: every other package reaches Communications through its contracts package.
  expect(dependents).toEqual([]);
  for (const directory of workspace.filter((candidate) => candidate !== COMMUNICATIONS_DIRECTORY)) {
    const nonTestSources = importsOf(directory, COMMUNICATIONS_PACKAGE).filter((file) => !file.includes('/tests/'));
    expect([directory, nonTestSources]).toEqual([directory, []]);
  }
});

it('limits the reviewed Privacy dependency to the published Owner Coverage contract', () => {
  const dependencies = declaredDependencies(REVIEWED_PRIVACY_DEPENDENT);
  expect(dependencies.has(COMMUNICATIONS_PACKAGE)).toBe(false);
  expect(dependencies.has(COMMUNICATIONS_CONTRACTS_PACKAGE)).toBe(true);
  expect(dependencies.has(EMAIL_DELIVERY_PACKAGE)).toBe(false);
  expect(importsOf(REVIEWED_PRIVACY_DEPENDENT, COMMUNICATIONS_PACKAGE)).toEqual([]);
  expect(importsOf(REVIEWED_PRIVACY_DEPENDENT, EMAIL_DELIVERY_PACKAGE)).toEqual([]);
  // Production code reaches Communications only through the published descriptor and receipt client; test doubles may also
  // use the published Owner Coverage assessment, inventory and outcome vocabulary.
  for (const directory of ['src', 'shared']) {
    expect(
      unpublishedUses(
        COMMUNICATIONS_CONTRACTS_SPECIFIER,
        `${REVIEWED_PRIVACY_DEPENDENT}/${directory}`,
        PUBLISHED_PRIVACY_PRODUCTION_SUBPATHS,
      ),
    ).toEqual([]);
  }
  expect(
    unpublishedUses(
      COMMUNICATIONS_CONTRACTS_SPECIFIER,
      `${REVIEWED_PRIVACY_DEPENDENT}/tests`,
      PUBLISHED_PRIVACY_TEST_SUBPATHS,
    ),
  ).toEqual([]);
});

it('limits the reviewed Portal Auth source worker dependency to the published request, outcome and history contracts, the submit client and the outcome feed client', () => {
  const dependencies = declaredDependencies(REVIEWED_SOURCE_WORKER_DEPENDENT);
  expect(dependencies.has(COMMUNICATIONS_PACKAGE)).toBe(false);
  expect(importsOf(REVIEWED_SOURCE_WORKER_DEPENDENT, COMMUNICATIONS_PACKAGE)).toEqual([]);
  // Every contracts subpath the package names, in production code and tests alike, is a published one.
  expect(
    unpublishedUses(COMMUNICATIONS_CONTRACTS_SPECIFIER, REVIEWED_SOURCE_WORKER_DEPENDENT, [
      PUBLISHED_REQUEST_CONTRACT,
      PUBLISHED_SUBMIT_REQUEST_CLIENT,
      PUBLISHED_OUTCOME_FEED_CONTRACT,
      PUBLISHED_OUTCOME_FEED_CLIENT,
      PUBLISHED_COMMUNICATION_HISTORY_CONTRACT,
    ]),
  ).toEqual([]);
  // Only the source worker's gateway names the submit client; no API, page, Action or relay code of the package reaches Communications.
  expect(
    sourceFiles(REVIEWED_SOURCE_WORKER_DEPENDENT).filter((file) =>
      mentionsSpecifier(
        readFileSync(path.join(appRoot, file), 'utf-8'),
        `${COMMUNICATIONS_CONTRACTS_PACKAGE}${PUBLISHED_SUBMIT_REQUEST_CLIENT}`,
      ),
    ),
  ).toEqual([SOURCE_WORKER_GATEWAY]);
  // Only the invitation outcome observer's gateway names the outcome feed client.
  expect(
    sourceFiles(REVIEWED_SOURCE_WORKER_DEPENDENT).filter((file) =>
      mentionsSpecifier(
        readFileSync(path.join(appRoot, file), 'utf-8'),
        `${COMMUNICATIONS_CONTRACTS_PACKAGE}${PUBLISHED_OUTCOME_FEED_CLIENT}`,
      ),
    ),
  ).toEqual([INVITATION_OUTCOME_GATEWAY]);
});

it('still rejects any import beyond the reviewed published subpaths', () => {
  const workerAllowed = [PUBLISHED_REQUEST_CONTRACT, PUBLISHED_SUBMIT_REQUEST_CLIENT];
  expect(
    unpublishedSubpaths(
      COMMUNICATIONS_CONTRACTS_SPECIFIER,
      "import { executeSubmitCommunicationRequestWithAuthorization } from '@app/communications-contracts/submit-communication-request/client';",
      workerAllowed,
    ),
  ).toEqual([]);
  expect(
    unpublishedSubpaths(
      COMMUNICATIONS_CONTRACTS_SPECIFIER,
      [
        "import { Api } from '@app/communications-contracts/submit-communication-request';",
        "import { receipt } from '@app/communications-contracts/privacy-owner-execution-outcome/client';",
        "import { x } from '@app/communications-contracts/src/communication-request';",
        'await import("@app/communications-contracts")',
      ].join('\n'),
      workerAllowed,
    ),
  ).toEqual([
    '/submit-communication-request',
    '/privacy-owner-execution-outcome/client',
    '/src/communication-request',
    '',
  ]);
  // The private deployment package is a different package and is rejected on any subpath, even a published contracts one.
  expect(
    unpublishedSubpaths(
      COMMUNICATIONS_SPECIFIER,
      [
        "import { client } from '@app/communications/api/client';",
        "import { entry } from '@app/communications/outbox-worker-host';",
        'await import("@app/communications")',
        "import type { Request } from '@app/communications-contracts';",
      ].join('\n'),
      [],
    ),
  ).toEqual(['/api/client', '/outbox-worker-host', '']);
});

it('keeps the Communications contracts schema-only and independent of the deployment, its provider and the Privacy deployment', () => {
  const dependencies = declaredDependencies('packages/communications-contracts');
  expect(dependencies.has(COMMUNICATIONS_PACKAGE)).toBe(false);
  expect(dependencies.has(EMAIL_DELIVERY_PACKAGE)).toBe(false);
  expect(dependencies.has('@app/privacy')).toBe(false);
  expect(importsOf('packages/communications-contracts/src', COMMUNICATIONS_PACKAGE)).toEqual([]);
  expect(importsOf('packages/communications-contracts/src', '@app/privacy')).toEqual([]);
});

/**
 * [#1615] Who may depend on the email transport. A new dependent is how a module would start sending its own e-mail from its
 * own business data, past Communications, so it is reviewed here. Commerce Portal Auth sends through the package, the
 * Messaging Adapter (#1598) submits through it, and Communications names its types only.
 */
const EMAIL_TRANSPORT_DIRECTORY = 'packages/email-delivery';
const MESSAGING_ADAPTER_DIRECTORY = 'packages/messaging-adapter';
/** The demo's mail dispatch package, the one demo-only dependent of the transport. */
const EMAIL_DISPATCH_DIRECTORY = 'packages/email-dispatch';
/**
 * Demo-only dependents of the dispatch package, all older than Communications: the workspace root runs the demo email
 * dispatcher, the Shell owns the demo staff e-mail API, Commerce Portal Auth sends through its platform transport, and
 * three demo modules read their own delivery receipts.
 */
const DEMO_EMAIL_DEPENDENTS = [
  '.',
  SHELL_DIRECTORY,
  REVIEWED_SOURCE_WORKER_DEPENDENT,
  'verticals/facility-operations',
  'verticals/finance-billing',
  'verticals/merchandise',
] as const;
const REVIEWED_EMAIL_DEPENDENTS = EffectArray.sort(
  [MESSAGING_ADAPTER_DIRECTORY, REVIEWED_SOURCE_WORKER_DEPENDENT, COMMUNICATIONS_DIRECTORY, EMAIL_DISPATCH_DIRECTORY],
  Order.String,
);
const REVIEWED_DISPATCH_DEPENDENTS = EffectArray.sort([...DEMO_EMAIL_DEPENDENTS], Order.String);
/** Only the Communications deployment composes the Messaging Adapter; it is infrastructure of that one owner. */
const REVIEWED_ADAPTER_DEPENDENTS = [COMMUNICATIONS_DIRECTORY] as const;
const dependentsOf = (packageName: string, declared: readonly (readonly [string, ReadonlySet<string>])[]) =>
  EffectArray.sort(
    declared.filter(([, dependencies]) => dependencies.has(packageName)).map(([directory]) => directory),
    Order.String,
  );

/** A workspace package, by its name and by a path into its sources. */
interface Guarded {
  readonly packageName: string;
  readonly sourcePath: string;
}
const EMAIL_TRANSPORT: Guarded = { packageName: EMAIL_DELIVERY_PACKAGE, sourcePath: 'email-delivery/src/' };
const MESSAGING_ADAPTER: Guarded = { packageName: MESSAGING_ADAPTER_PACKAGE, sourcePath: 'messaging-adapter/src/' };
const names = (specifier: string, { packageName, sourcePath }: Guarded) =>
  specifier.includes(packageName) || specifier.includes(sourcePath);

/** One load of a module by a source: what it names, and whether it takes anything at run time. */
interface Load {
  readonly specifier: string;
  readonly typeOnly: boolean;
}

/**
 * Every load of a source: static and dynamic imports, re-exports, `require`, `import x = require(...)`, and any call handed
 * a module name as its first argument, which is what the function `createRequire` returns is. A comment is none of them.
 */
const loadsOf = (file: string, source: string): readonly Load[] => {
  const { module, program } = parseSync(file, source);
  const loads: Load[] = module.dynamicImports.map(({ moduleRequest }) => ({
    specifier: source.slice(moduleRequest.start, moduleRequest.end),
    typeOnly: false,
  }));
  const add = (specifier: string | undefined, kind: string | undefined) => {
    if (specifier !== undefined) {
      loads.push({ specifier, typeOnly: kind === 'type' });
    }
  };
  new Visitor({
    CallExpression: (node) => {
      const [first] = node.arguments;
      if (first?.type === 'Literal' && Predicate.isString(first.value)) {
        add(first.value, 'value');
      }
    },
    ExportAllDeclaration: (node) => add(node.source.value, node.exportKind),
    ExportNamedDeclaration: (node) => add(node.source?.value, node.exportKind),
    ImportDeclaration: (node) => add(node.source.value, node.importKind),
    TSImportEqualsDeclaration: (node) => {
      if (node.moduleReference.type === 'TSExternalModuleReference') {
        add(node.moduleReference.expression.value, node.importKind);
      }
    },
  }).visit(program);
  return loads;
};

/** Whether a source loads or re-exports a package, by its name or by a path into it. */
const reaches = (guarded: Guarded, file: string, source: string): boolean =>
  loadsOf(file, source).some(({ specifier }) => names(specifier, guarded));

/** How often a source loads the email transport at run time: by anything but `import type` or `export type`. */
const runtimeEmailLoadsOf = (file: string, source: string): number =>
  loadsOf(file, source).filter(({ specifier, typeOnly }) => !typeOnly && names(specifier, EMAIL_TRANSPORT)).length;

const declaredByPackage = () =>
  ['.', ...WORKSPACE_PARENTS.flatMap((parent) => workspaceDirectories(parent))].map(
    (directory) => [directory, declaredDependencies(directory)] as const,
  );

/** The sources outside the allowed directories that reach a package; the repository's own tooling tests are no runtime. */
const reachingOutside = (guarded: Guarded, allowed: readonly string[]) => {
  const reviewed = new Set(allowed);
  return [...WORKSPACE_PARENTS.flatMap((parent) => workspaceDirectories(parent)), 'scripts']
    .filter((directory) => !reviewed.has(directory))
    .flatMap((directory) => sourceFiles(directory))
    .filter((file) => !file.startsWith('scripts/tests/'))
    .filter((file) => reaches(guarded, file, readFileSync(path.join(appRoot, file), 'utf-8')));
};

it('lets only Commerce Portal Auth, Communications, the Messaging Adapter and the demo dispatch package depend on the email transport', () => {
  const declared = declaredByPackage();
  expect(dependentsOf(EMAIL_DELIVERY_PACKAGE, declared)).toEqual(REVIEWED_EMAIL_DEPENDENTS);
  expect(dependentsOf(EMAIL_DISPATCH_PACKAGE, declared)).toEqual(REVIEWED_DISPATCH_DEPENDENTS);
  // the negative case: a module that starts to depend on the transport is reported
  const added = ['verticals/fictional-sender', new Set([EMAIL_DELIVERY_PACKAGE])] as const;
  expect(dependentsOf(EMAIL_DELIVERY_PACKAGE, [...declared, added])).toEqual(
    EffectArray.sort([...REVIEWED_EMAIL_DEPENDENTS, added[0]], Order.String),
  );
});

it('lets no other workspace package or script reach the email transport', () => {
  expect(
    reachingOutside(EMAIL_TRANSPORT, [...REVIEWED_EMAIL_DEPENDENTS, EMAIL_TRANSPORT_DIRECTORY]).toSorted(),
  ).toEqual([]);
});

/**
 * [#1617] The Messaging Adapter stays a library of two public inputs: Communications' published contracts and the email
 * transport. It cannot import the Communications deployment, a business owner or a database client, which is what keeps
 * "no private import" checkable.
 */
const appDependenciesOf = (dependencies: ReadonlySet<string>) =>
  EffectArray.sort(
    [...dependencies].filter((name) => name.startsWith('@app/')),
    Order.String,
  );
const ADAPTER_APP_DEPENDENCIES = [COMMUNICATIONS_CONTRACTS_PACKAGE, EMAIL_DELIVERY_PACKAGE];

it('keeps the Messaging Adapter on the published contracts and the email transport alone', () => {
  const manifest = readManifest(MESSAGING_ADAPTER_DIRECTORY);
  expect(Object.keys(manifest.dependencies ?? {}).toSorted()).toEqual([
    COMMUNICATIONS_CONTRACTS_PACKAGE,
    EMAIL_DELIVERY_PACKAGE,
    '@noble/hashes',
    'effect',
  ]);
  const declared = declaredDependencies(MESSAGING_ADAPTER_DIRECTORY);
  expect(appDependenciesOf(declared)).toEqual(ADAPTER_APP_DEPENDENCIES);
  // the negative case: an adapter that starts to depend on its owner or on a database owner is reported
  expect(appDependenciesOf(new Set([...declared, COMMUNICATIONS_PACKAGE, '@app/core-runtime']))).not.toEqual(
    ADAPTER_APP_DEPENDENCIES,
  );
});

it('lets only Communications depend on or reach the Messaging Adapter', () => {
  const declared = declaredByPackage();
  expect(dependentsOf(MESSAGING_ADAPTER_PACKAGE, declared)).toEqual([...REVIEWED_ADAPTER_DEPENDENTS]);
  const added = ['verticals/fictional-sender', new Set([MESSAGING_ADAPTER_PACKAGE])] as const;
  expect(dependentsOf(MESSAGING_ADAPTER_PACKAGE, [...declared, added])).toEqual([
    ...REVIEWED_ADAPTER_DEPENDENTS,
    added[0],
  ]);
  expect(reachingOutside(MESSAGING_ADAPTER, [...REVIEWED_ADAPTER_DEPENDENTS, MESSAGING_ADAPTER_DIRECTORY])).toEqual([]);
  // the negative case of the reach scan
  expect(reaches(MESSAGING_ADAPTER, 'source.ts', "import '@app/messaging-adapter/transport';")).toBe(true);
});

it.each([
  ["import { EmailDeliveryService } from '@app/email-delivery/server';", true],
  ["import { ResendEmailDeliveryLive } from '../../../packages/email-delivery/src/resend.ts';", true],
  ["export * from '@app/email-delivery/resend';", true],
  ['export const load = () => import(`@app/email-delivery/resend`);', true],
  ["const transport = require('@app/email-delivery/resend');", true],
  ["import transport = require('@app/email-delivery/resend');", true],
  ["const load = createRequire(import.meta.url);\nload('@app/email-delivery/resend');", true],
  ["createRequire(import.meta.url)('../../packages/email-delivery/src/resend.ts');", true],
  ['/** The reasons of the provider seam (`@app/email-delivery`). */\nexport const reason = 1;', false],
])('sees the email transport reached by %s: %s', (source, reached) => {
  expect(reaches(EMAIL_TRANSPORT, 'source.ts', source)).toBe(reached);
});

it('lets production Communications sources name the email transport in types only', () => {
  const production = sourceFiles(COMMUNICATIONS_DIRECTORY).filter(
    (file) =>
      !file.includes('/tests/') && reaches(EMAIL_TRANSPORT, file, readFileSync(path.join(appRoot, file), 'utf-8')),
  );
  // the control: the scan does see the type imports that exist
  expect(production.length).toBeGreaterThan(0);
  for (const file of production) {
    const source = readFileSync(path.join(appRoot, file), 'utf-8');
    expect([file, runtimeEmailLoadsOf(file, source)]).toEqual([file, 0]);
  }
});

it.each([
  ["import { EmailDeliveryService } from '@app/email-delivery/server';", 1],
  ["import { type EmailDeliveryRejected } from '@app/email-delivery/server';", 1],
  ["import '@app/email-delivery/resend';", 1],
  ["export { ResendEmailDeliveryLive } from '@app/email-delivery/resend';", 1],
  ["export * from '@app/email-delivery/server';", 1],
  ["export const load = () => import('@app/email-delivery/resend');", 1],
  ["import type { EmailDeliveryRejected } from '@app/email-delivery/server';", 0],
  ["export type { EmailDeliveryError } from '@app/email-delivery/server';", 0],
  ["import { ResendEmailDeliveryLive } from '../../../packages/email-delivery/src/resend.ts';", 1],
  ["export * from '../../../packages/email-delivery/src/server.ts';", 1],
  ["const transport = require('@app/email-delivery/resend');", 1],
  ["import transport = require('@app/email-delivery/resend');", 1],
  ["createRequire(import.meta.url)('@app/email-delivery/resend');", 1],
])('counts the run time loads of the email transport in %s', (source, loads) => {
  expect(runtimeEmailLoadsOf('source.ts', source)).toBe(loads);
});

const ReviewedTopologySchema = Schema.Struct({
  shell: Schema.Struct({
    id: Schema.String,
    package: Schema.NonEmptyString,
    path: Schema.NonEmptyString,
  }),
  verticals: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      package: Schema.NonEmptyString,
      path: Schema.NonEmptyString,
    }),
  ),
});
const topology = Schema.decodeUnknownSync(Schema.fromJsonString(ReviewedTopologySchema))(
  readFileSync(path.join(appRoot, 'topology/reference-topology.json'), 'utf-8'),
);
const available = [topology.shell, ...topology.verticals].map((unit) => ({
  id: unit.id,
  packageName: unit.package,
  path: unit.path,
}));
const reviewedIntent = Schema.decodeUnknownSync(Schema.fromJsonString(ApplicationReleaseIntentSchema))(
  readFileSync(path.join(appRoot, 'topology/application-release-intent.json'), 'utf-8'),
);

it.effect('releases lean Core with no business module, so Communications is neither selected nor required', () =>
  Effect.gen(function* leanCoreSelection() {
    expect(available.map(({ id }) => id)).toContain(COMMUNICATIONS_APP_ID);

    const selection = yield* selectApplicationReleaseUnits({ modules: [] }, available, []);

    expect(selection.complete).toEqual([]);
    expect(selection.removed).toEqual([]);
    expect(selection.shell.unit.id).toBe(SHELL_APP_ID);
  }),
);

/** The reviewed composition of the other modules: the demo composes Communications beside them, for the invitation e-mail. */
const unrelatedIntent = { modules: reviewedIntent.modules.filter(({ appId }) => appId !== COMMUNICATIONS_APP_ID) };

it.effect('releases the reviewed unrelated composition without Communications or its configuration', () =>
  Effect.gen(function* unrelatedSelection() {
    const selection = yield* selectApplicationReleaseUnits(unrelatedIntent, available, []);

    expect(selection.complete.map(({ id }) => id)).toEqual(unrelatedIntent.modules.map(({ appId }) => appId));
    expect(selection.complete.map(({ id }) => id)).not.toContain(COMMUNICATIONS_APP_ID);
    expect(selection.fresh.map(({ id }) => id)).not.toContain(COMMUNICATIONS_APP_ID);
    expect(selection.retained.map(({ id }) => id)).not.toContain(COMMUNICATIONS_APP_ID);
  }),
);

it.effect('selects Communications only when a reviewed intent names it, and then only that deployment', () =>
  Effect.gen(function* explicitSelection() {
    const withCommunications = yield* selectApplicationReleaseUnits(
      { modules: [...unrelatedIntent.modules, { appId: COMMUNICATIONS_APP_ID }] },
      available,
      [],
    );
    const without = yield* selectApplicationReleaseUnits(unrelatedIntent, available, []);

    expect(withCommunications.complete.map(({ id }) => id)).toEqual([
      ...without.complete.map(({ id }) => id),
      COMMUNICATIONS_APP_ID,
    ]);
  }),
);

/**
 * E21 on the Communications constants that now live INSIDE lean Core (R-D4): the shared gateway contract, the Privacy dispatch
 * consumer registry, the stage workload keys, the provenance vocabulary and the Shell's dispatch evidence. They are inert,
 * frozen data (keys, tags and an appId); no lean-Core source imports Communications, reads its configuration or starts anything of
 * it. This guard pins EXACTLY which identifiers are allowed to mention Communications in each lean-Core source file, so a new
 * constant, a new coupling or a new file fails here and has to be reviewed. Comments are not scanned.
 */
const LEAN_CORE_SOURCE_DIRECTORIES = [
  'packages/shared-contracts/src',
  'packages/core-runtime/src',
  'packages/gateway-principal-verifier/src',
  'apps/shell-super-app/api',
  'apps/shell-super-app/src',
] as const;
const RECEIPT_TAG = 'CommunicationsReceipt';
const COMMUNICATIONS_MODULE = 'communications.core';
const INVITATION_ASSESSMENT_WORKLOAD = 'commerce.customer-context.communications-invitation-assessment';
const INVITATION_RELEASE_WORKLOAD = 'commerce.customer-context.communications-invitation-release';
const PRE_VERIFICATION_CHECK_WORKLOAD = 'privacy.core.communications-pre-verification-check';
const REQUEST_SOURCE_WORKLOAD = 'communications.core.request-source';
const INVITATION_ROUTE_IDENTIFIERS = [
  INVITATION_ASSESSMENT_WORKLOAD,
  INVITATION_RELEASE_WORKLOAD,
  'commerce.customer-context.counterparty-invitation-communication-observation-requested.v1',
  'commerce.customer-context.counterparty-invitation-communication-requested.v1',
  'commerce.customer-context.observe-counterparty-invitation-communication-outcome',
  'commerce.customer-context.relay-counterparty-invitation-communication',
  'commerce.customer-context.submit-counterparty-invitation-communication-request',
  'commerce.customer-context.submit-portal-auth-communication-request',
  COMMUNICATIONS_APP_ID,
  COMMUNICATIONS_MODULE,
  'communications.core.api.communication-outcome-feed',
  'communications.core.communication-outcome-feed.read',
  'communications.core.communication-request.submit',
  'communications.core.message-handoff-requested.v1',
  'communications.core.message-intent',
  'communications.core.message-intent-prepared.v1',
  'communications.core.prepare-message-handoff',
  'communications.core.relay-message-handoff',
  REQUEST_SOURCE_WORKLOAD,
  'communications.core.submit-communication-request',
  PRE_VERIFICATION_CHECK_WORKLOAD,
];
const REVIEWED_COMMUNICATIONS_CONSTANTS = {
  // the invitation route scope (#1405): the finite, reviewed calls for which a worker may name the invitation's company
  'apps/shell-super-app/api/auth/gateway-invitation-route-scope.ts': INVITATION_ROUTE_IDENTIFIERS,
  'apps/shell-super-app/api/auth/gateway-privacy-dispatch-evidence.ts': [RECEIPT_TAG],
  'packages/core-runtime/src/auth/system-principal-context-provenance.ts': [RECEIPT_TAG],
  'packages/shared-contracts/src/gateway-context.ts': [
    RECEIPT_TAG,
    'communications',
    COMMUNICATIONS_MODULE,
    'communications.core.api.privacy-owner-execution-outcome',
    'communications.core.privacy-owner-execution-outcome.read',
  ],
  'packages/shared-contracts/src/privacy-dispatch-consumers.ts': [
    RECEIPT_TAG,
    'communications',
    COMMUNICATIONS_MODULE,
    'communications.core.owner-execution-evidence-recorded.v1',
    'communications.core.receive-privacy-measure',
    'communications.core.record-owner-execution-evidence',
    'communications.core.report-privacy-owner-outcome',
    'communications.core.requirement.privacy-report-recorded-owner-outcome',
    'communications.moduleKey',
    'privacy.core.requirement.communications-owner-execution-outcome',
  ],
} satisfies Record<string, readonly string[]>;
const ChainCallSchema = Schema.fromJsonString(
  Schema.Struct({
    jobKey: Schema.String.pipe(Schema.brand('JobKey')),
    workloadKey: Schema.String.pipe(Schema.brand('WorkloadKey')),
  }),
);
const COMMUNICATIONS_IDENTIFIER = /(?<![\w.-])[\w.-]*[Cc]ommunications?[\w.-]*/gu;
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//gu;
const LINE_COMMENT = /\/\/.*/gu;

/** The distinct identifiers of a source that mention Communications, outside comments. */
const communicationsIdentifiersOf = (source: string): readonly string[] => [
  ...new Set(
    [...source.replaceAll(BLOCK_COMMENT, '').replaceAll(LINE_COMMENT, '').matchAll(COMMUNICATIONS_IDENTIFIER)].map(
      ([identifier]) => identifier,
    ),
  ),
];
const isTestOrBuildOutput = (file: string) =>
  /\/(?:tests?|dist|\.output)\//u.test(file) || /\.test\.[cm]?[jt]sx?$/u.test(file);

it('pins every Communications constant inside lean Core, the Shell and the gateway verifier to a reviewed identifier', () => {
  const found = Object.fromEntries(
    LEAN_CORE_SOURCE_DIRECTORIES.flatMap((directory) =>
      sourceFiles(directory)
        .filter((file) => !isTestOrBuildOutput(file))
        .flatMap((file) => {
          const identifiers = communicationsIdentifiersOf(readFileSync(path.join(appRoot, file), 'utf-8'));
          return identifiers.length === 0 ? [] : [[file, EffectArray.sort(identifiers, Order.String)] as const];
        }),
    ),
  );
  const reviewed = Object.fromEntries(
    Object.entries(REVIEWED_COMMUNICATIONS_CONSTANTS).map(([file, identifiers]) => [
      file,
      EffectArray.sort(identifiers, Order.String),
    ]),
  );
  expect(found).toEqual(reviewed);
});

it('gives every workload key of the Communications owner chain to one job, so one system Principal holds it', () => {
  // Core refuses a call whose receiver key two system Principals of a Tenant hold, and an enrolment binds by job
  const chain = Object.entries(REVIEWED_REGISTERED_WORKLOAD_CALLS).flatMap(([caller, calls]) =>
    caller === 'communications' || caller === 'commerce-customer-context'
      ? calls.map((call) => Schema.decodeUnknownSync(ChainCallSchema)(call))
      : [],
  );
  const jobsOf = (workloadKey: string) => [
    ...new Set(chain.filter((call) => String(call.workloadKey) === workloadKey).map(({ jobKey }) => String(jobKey))),
  ];
  const handoff = 'communications.core.message-handoff';
  const source = 'commerce.customer-context.submit-portal-auth-communication-request';
  /** Each receiver key with the one job whose system Principal holds it. */
  const holders = [
    ['commerce.customer-context.communications-source-assessment', handoff],
    ['commerce.customer-context.communications-protected-release', handoff],
    ['commerce.customer-context.communications-invitation-assessment', handoff],
    ['commerce.customer-context.communications-invitation-release', handoff],
    ['privacy.core.communications-pre-verification-check', handoff],
    ['communications.core.request-source', source],
    ['privacy.core.pre-verification-subject-source', source],
    ['party.registry.invitation-original-address-read', handoff],
  ] as const;
  expect(holders.map(([workloadKey]) => [workloadKey, jobsOf(workloadKey)])).toEqual(
    holders.map(([workloadKey, jobKey]) => [workloadKey, [jobKey]]),
  );
});

it('keeps the Communications identifier scan honest: it finds an added constant and ignores a comment', () => {
  expect(communicationsIdentifiersOf("const key = 'communications.core.new-thing';")).toEqual([
    'communications.core.new-thing',
  ]);
  expect(communicationsIdentifiersOf('// Communications is mentioned here only\n/* Communications */')).toEqual([]);
  // an import of the contracts or the deployment package names Communications as well, so it is found too
  expect(communicationsIdentifiersOf("import { x } from '@app/communications-contracts/y';")).toEqual([
    'communications-contracts',
  ]);
});

it('keeps the Communications dispatch consumer inert, frozen data that no other consumer depends on', () => {
  const consumer = privacyDispatchConsumers[COMMUNICATIONS_MODULE];
  expect(consumer).toBeDefined();
  expect(Object.isFrozen(consumer)).toBe(true);
  // every string it carries names Communications' own keys or the Privacy requirement for its receipt: data, never an
  // endpoint or a credential
  expect(JSON.stringify(consumer)).not.toMatch(/https?:|secret|password|token/iu);
  // Symmy's consumer is keyed and resolved independently of it
  expect(privacyDispatchConsumerOfWorker('integration.symmy.symmy-job-privacy-dispatch')?.moduleKey).toBe(
    'integration.symmy',
  );
  expect(privacyDispatchConsumerOfWorker('communications.core.receive-privacy-measure')?.moduleKey).toBe(
    'communications.core',
  );
  expect(privacyDispatchConsumerOfWorker('unrelated.worker')).toBeUndefined();
});

it('keeps Communications in the topology-driven app host, never a standalone demo service', () => {
  const manifest = readFileSync(path.join(appRoot, 'zerops.yaml'), 'utf-8');
  const importManifest = readFileSync(path.join(appRoot, 'zerops-import.yaml'), 'utf-8');
  expect(manifest).toMatch(/- setup: app\n/u);
  expect(manifest).not.toMatch(/- setup: ['"]?communications/iu);
  expect(importManifest).not.toMatch(/hostname: ['"]?communications/iu);
  expect(available.map(({ id }) => id)).toContain(COMMUNICATIONS_APP_ID);
});

it('keeps the shared app build and startup independent of Communications configuration', () => {
  const manifest = Schema.decodeUnknownSync(
    Schema.Struct({
      zerops: Schema.Array(
        Schema.Struct({
          build: Schema.Record(Schema.String, Schema.Unknown),
          run: Schema.Record(Schema.String, Schema.Unknown),
          setup: Schema.String,
        }),
      ),
    }),
  )(parse(readFileSync(path.join(appRoot, 'zerops.yaml'), 'utf-8')));
  const appSetups = manifest.zerops.filter(({ setup }) => setup === 'app');
  expect(appSetups).toHaveLength(1);
  for (const { build, run } of appSetups) {
    // Inspect keys as well as values: build/run env, secret references, API bases and every startup command.
    expect(JSON.stringify({ build, run })).not.toMatch(/communications/iu);
    expect(run['start']).toBe("sh -c 'cd app && exec node scripts/zerops/app-host.mts'");
  }
  // These read the host's boot settings and selected units, then launch their processes. Communications must be
  // selected through release intent, never required by a host-specific setting, module key or API base.
  for (const file of [
    'scripts/zerops/app-host.mts',
    'scripts/zerops/hosted-units.mts',
    'scripts/zerops/deployment-profile.mts',
    'scripts/zerops/serve-units.mts',
  ]) {
    expect([file, /communications/iu.test(readFileSync(path.join(appRoot, file), 'utf-8'))]).toEqual([file, false]);
  }
  // The shared owner configuration may describe opt-in callers, but must never make the Shell one of them.
  expect(JSON.stringify(OWNER_RUNTIME_CONFIGURATIONS.filter(({ unitId }) => unitId === SHELL_APP_ID))).not.toMatch(
    /communications/iu,
  );
});

it.effect('releases every single business module without selecting Communications unless it is named', () =>
  Effect.gen(function* everyModuleAlone() {
    const businessModules = available.filter(({ id }) => id !== COMMUNICATIONS_APP_ID && id !== SHELL_APP_ID);
    expect(businessModules.length).toBeGreaterThan(1);
    for (const { id } of businessModules) {
      const selection = yield* selectApplicationReleaseUnits({ modules: [{ appId: id }] }, available, []);
      expect([id, selection.complete.map(({ id: selected }) => selected)]).toEqual([id, [id]]);
      expect(selection.fresh.map(({ id: selected }) => selected)).not.toContain(COMMUNICATIONS_APP_ID);
      expect(selection.retained.map(({ id: selected }) => selected)).not.toContain(COMMUNICATIONS_APP_ID);
    }
    // the control: naming it selects it and only it
    const named = yield* selectApplicationReleaseUnits({ modules: [{ appId: COMMUNICATIONS_APP_ID }] }, available, []);
    expect(named.complete.map(({ id }) => id)).toEqual([COMMUNICATIONS_APP_ID]);
  }),
);
