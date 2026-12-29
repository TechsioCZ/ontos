import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  ActiveApplicationCompositionSnapshotSchema,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime/modules/active-application-composition';
import { OntosDeploymentIdentitySchema, OntosModuleDeploymentContractSchema } from '@app/core-runtime/modules/manifest';
import type {
  ActiveApplicationCompositionSnapshot,
  ActiveApplicationCompositionUnavailableError,
  OntosModuleDeploymentContract,
} from '@app/core-runtime';
import { makePublishedApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { OntosShellRuntimeContractSchema } from '../../../packages/core-runtime/src/modules/application-composition.ts';
import { applicationCompositionContentRevision } from '../../../packages/core-runtime/src/modules/application-composition-catalog.ts';
import { providesRequiredOperationContracts } from '../../../packages/core-runtime/src/modules/module-dependency-contracts.ts';
import { make as makeNodeHttpServer } from '@effect/platform-node/NodeHttpServer';
import type { PgClient } from '@effect/sql-pg';
import {
  Array as EffectArray,
  Clock,
  Config,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Order,
  Path,
  Queue,
  Ref,
  Schedule,
  Schema,
  Stream,
} from 'effect';
import type { PlatformError } from 'effect/PlatformError';
import type { Redacted } from 'effect';
import { ChildProcess } from 'effect/process';

import {
  encodeModuleCredentialHandover,
  MODULE_CREDENTIAL_HANDOVER_VARIABLE,
} from '../../zerops/module-credentials.mts';

export const c14AppRoot = fileURLToPath(new URL('../../../', import.meta.url));
const workspace = createRequire(`${c14AppRoot}package.json`);
export class SymmyC14ProductFixtureUnavailable extends Schema.TaggedError<SymmyC14ProductFixtureUnavailable>()(
  'SymmyC14ProductFixtureUnavailable',
  {
    cause: Schema.optionalKey(Schema.Redacted(Schema.Defect())),
    message: Schema.String,
  },
) {}
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });
const sourceLiteral = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const bundleArguments = ['--bundle', '--platform=node', '--format=esm', '--packages=external'] as const;
const redactedDiagnostic = (value: string) =>
  value
    .replaceAll(/(?<scheme>\b\w+:\/\/)[^\s/@]+@/gu, '$<scheme>[redacted]@')
    .replaceAll(/eyJ[\w-]+\.[\w-]+\.[\w-]+/gu, '[redacted]')
    .slice(-4096);
const compositionFailure = (error: ActiveApplicationCompositionUnavailableError) => {
  const reason = Schema.decodeUnknownOption(Schema.Struct({ reason: Schema.String }))(error.cause);
  if (Option.isSome(reason)) {
    return unavailable(`Genuine composition: ${error.reason}; ${reason.value.reason}`);
  }
  const text = Schema.decodeUnknownOption(Schema.String)(error.cause);
  if (Option.isSome(text)) {
    return unavailable(`Genuine composition: ${error.reason}; ${text.value}`);
  }
  const message = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }))(error.cause);
  return unavailable(`Genuine composition: ${error.reason}; ${Option.isSome(message) ? message.value.message : ''}`);
};

/**
 * Fixture ports come from a block below the kernel's ephemeral range (32768-60999 on Linux, 49152-65535
 * on macOS), one block per scheduler lane, or block 0 outside the scheduler. A port taken from the
 * ephemeral range and released before an owner child binds it can meanwhile become the local port of
 * any outgoing connection on the runner, and the other lane opens many. Inside its block a lane runs one
 * test process at a time, and that process never hands out a port twice.
 */
const fixturePortBase = 20_000;
const fixturePortBlock = 2000;
const FixturePortLane = Config.Int('ONTOS_CI_WORKER_SLOT').pipe(Config.withDefault(0));
const handedOutPorts = new Set<number>();

// A reservation needs only the scoped listener, not a new HTTP platform and Node service layer.
const bindFixturePort = (port: number) =>
  Effect.isSuccess(makeNodeHttpServer(createServer, { host: '127.0.0.1', port }));

/**
 * Allocates `count` loopback ports with every listener held open at once, so no two of them, and no
 * other fixture of this lane, can receive the same port. The listeners are released together when this
 * effect completes, immediately before the owner children bind the ports.
 */
export const nativePortList = (
  count: number,
): Effect.Effect<readonly number[], Config.ConfigError | SymmyC14ProductFixtureUnavailable> =>
  Effect.scoped(
    Effect.gen(function* allocateFixturePorts() {
      const start = fixturePortBase + (yield* FixturePortLane) * fixturePortBlock;
      const ports: number[] = [];
      let candidate = start;
      yield* Effect.whileLoop({
        body: () => (handedOutPorts.has(candidate) ? Effect.succeed(false) : bindFixturePort(candidate)),
        step: (bound) => {
          if (bound) {
            ports.push(candidate);
          }
          candidate += 1;
        },
        while: () => ports.length !== count && candidate < start + fixturePortBlock,
      });
      if (ports.length < count) {
        return yield* unavailable(`Fixture port block ${start} has fewer than ${count} free ports`);
      }
      for (const port of ports) {
        handedOutPorts.add(port);
      }
      return ports;
    }),
  );

/** `nativePortList` for the fixtures that address their ports by owner appId. */
export const nativePorts = (keys: readonly string[]) =>
  nativePortList(keys.length).pipe(Effect.map((ports) => new Map(EffectArray.zip(keys, ports))));

export const publishedOwnerContracts = Effect.fn('SymmyC14ProductFixture.publishedOwnerContracts')(
  function* publishedOwnerContracts(owners: readonly string[]) {
    // Load the native runtime once for this composition, not once per owner.
    // Only the canonical derivation's published DTO crosses into Rstest. Opaque owner registration values stay in the
    // native runtime that created them. The contract is derived, never written: a unit's dist/ may be a kept build
    // whose outputs no fixture may rewrite.
    const program = `import { Effect, ManagedRuntime, Schema } from 'effect';
    import { NodeServices } from '@effect/platform-node';
    import { deriveOntosModuleDeploymentContracts } from './scripts/generate-ontos-module-contract.mts';
    import { OntosModuleDeploymentContractSchema } from '@app/core-runtime/modules/manifest';
    const runtime = ManagedRuntime.make(NodeServices.layer);
    try {
      const text = await runtime.runPromise(deriveOntosModuleDeploymentContracts(process.argv.slice(1)).pipe(
        Effect.flatMap(Schema.encodeEffect(Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema))))));
      process.stdout.write(text);
    } finally { await runtime.dispose(); }`;
    const generator = yield* ChildProcess.make(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '--eval', program, '--', ...owners],
      { cwd: c14AppRoot, env: { APP_ENV_PATH: '/dev/null' }, extendEnv: true, stderr: 'pipe', stdout: 'pipe' },
    );
    const [exit, errors, output] = yield* Effect.all(
      [
        generator.exitCode,
        generator.stderr.pipe(Stream.decodeText(), Stream.runCollect),
        generator.stdout.pipe(Stream.decodeText(), Stream.runCollect),
      ],
      { concurrency: 3 },
    );
    if (Number(exit) !== 0) {
      return yield* unavailable(
        `Actual ${owners.join(', ')} metadata derivation failed: ${redactedDiagnostic(errors.join(''))}`,
      );
    }
    const document = output.join('');
    const contracts = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Schema.Array(OntosModuleDeploymentContractSchema)),
    )(document);
    if (contracts.length !== owners.length || contracts.some(({ deployment }, i) => deployment.appId !== owners[i])) {
      return yield* unavailable('Published owner contracts differ from the requested composition');
    }
    return contracts;
  },
);

const C14PolicyFixtureOwnerSchema = Schema.Literals(['assortment', 'tax']);
export type C14PolicyFixtureOwner = typeof C14PolicyFixtureOwnerSchema.Type;

/** Cross-owner proof reads only the allowlisted published deployment DTOs, never another owner's runtime. */
export const symmyOwnerProviderContractProof = (contracts: readonly OntosModuleDeploymentContract[]) => {
  const consumer = contracts.find(({ manifest }) => manifest.module.id === 'integration.symmy');
  const requirements = (consumer?.manifest.requirements?.operations ?? []).filter(
    ({ entrypointKey, provider }) =>
      entrypointKey === 'integration.symmy.execute-symmy-job' &&
      (provider.moduleId === 'commerce.catalog' || provider.moduleId === 'commerce.inventory'),
  );
  const missing = requirements.filter(({ provider }) => {
    const owner = contracts.find(({ manifest }) => manifest.module.id === provider.moduleId);
    return !providesRequiredOperationContracts(owner?.manifest.publicSurface.operationContracts, [provider]);
  });
  return { checked: requirements.length, missing: missing.map(({ provider }) => provider.entrypointKey) };
};

/** The admitted Composition of exactly these published owner contracts and the published Shell. */
export const publishedComposition = Effect.fn('SymmyC14ProductFixture.publishedComposition')(
  function* publishedComposition(
    contracts: readonly OntosModuleDeploymentContract[],
    backends: Readonly<Record<string, string>>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const runtimeDocument = yield* fs.readFileString(
      `${c14AppRoot}/apps/shell-super-app/dist/public/.well-known/ontos-shell-runtime.json`,
    );
    const runtime = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(OntosShellRuntimeContractSchema))(
      runtimeDocument,
    );
    const base = yield* makePublishedApplicationCompositionSnapshotFixture({
      contractInputs: contracts,
      publishedShellRuntime: { document: runtimeDocument, receiverDeployment: runtime.deployment },
      validityMs: Duration.toMillis(Duration.minutes(30)),
    }).pipe(Effect.mapError(compositionFailure));
    const composition = {
      ...base.composition,
      modules: base.composition.modules.map((module) => ({
        ...module,
        backend: {
          baseUrl: backends[module.deployment.appId] ?? `https://${module.deployment.appId}.example.test/`,
          transport: 'node-http' as const,
        },
      })),
    };
    const snapshot = yield* validateActiveApplicationCompositionSnapshot({
      ...base,
      composition: { ...composition, revision: yield* applicationCompositionContentRevision(composition) },
    }).pipe(Effect.mapError(compositionFailure));
    return { contracts, snapshot };
  },
);

export const productComposition = Effect.fn('SymmyC14ProductFixture.composition')(function* productComposition(
  backends: Readonly<Record<string, string>>,
  fixtureOwners: readonly C14PolicyFixtureOwner[] = [],
) {
  const contracts = yield* publishedOwnerContracts([
    'symmy-integration',
    'catalog',
    'pricing',
    'price-group-catalog',
    'inventory',
    'party-registry',
    'commerce-customer-context',
    'privacy',
    'commerce-market-catalog',
    ...(fixtureOwners.includes('assortment') ? ['storefront-registry'] : []),
    ...fixtureOwners,
  ]);
  const providerProof = symmyOwnerProviderContractProof(contracts);
  if (providerProof.checked === 0 || providerProof.missing.length !== 0) {
    return yield* unavailable(
      `Published Symmy owner operation contracts are incomplete: checked ${providerProof.checked}; missing ${providerProof.missing.join(', ')}`,
    );
  }
  return yield* publishedComposition(contracts, backends);
});

const bundle = Effect.fn('SymmyC14ProductFixture.bundle')(function* bundle(args: readonly string[], cwd: string) {
  const child = yield* ChildProcess.make(workspace.resolve('esbuild/bin/esbuild'), args, {
    cwd,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [exit, errors] = yield* Effect.all(
    [child.exitCode, child.stderr.pipe(Stream.decodeText(), Stream.runCollect), Stream.runDrain(child.stdout)],
    { concurrency: 3 },
  );
  if (Number(exit) !== 0) {
    return yield* unavailable(`Actual owner artifact failed: ${redactedDiagnostic(errors.join(''))}`);
  }
  return yield* Effect.void;
});

// Node runs the same TypeScript receiver for every owner. Only the API bundle needs the
// owner's package scope and build marker, and the receiver loads that bundle by absolute path.
const receiverChild = `${c14AppRoot}/scripts/integration/support/symmy-c14-product-owner-child.mts`;
const SourceListSchema = Schema.fromJsonString(Schema.Array(Schema.String));
const MetafileSchema = Schema.fromJsonString(Schema.Struct({ inputs: Schema.Record(Schema.String, Schema.Unknown) }));

const sourceDigest = Effect.fn('SymmyC14ProductFixture.sourceDigest')(function* sourceDigest(input: {
  readonly directory: string;
  readonly key: string;
  readonly sources: readonly string[];
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = createHash('sha256').update(input.key);
  // Read a bounded window in parallel, but keep the byte stream in metafile order.
  for (const batch of EffectArray.chunksOf(input.sources, 8)) {
    const files = yield* Effect.forEach(
      batch,
      (source) => fs.readFile(path.resolve(input.directory, source)).pipe(Effect.map((bytes) => ({ bytes, source }))),
      { concurrency: 4 },
    );
    for (const { bytes, source } of files) {
      hash.update('\u0000').update(source).update('\u0000').update(bytes);
    }
  }
  return hash.digest('hex').slice(0, 32);
});

/**
 * The owner bundles use `--packages=external`, so each is a function of its key and of the
 * local sources esbuild read for it, which its metafile lists. An artifact is named after the key and
 * the bytes of those sources, so an edited source names a new artifact even while the published build
 * marker stays the same. The source list is kept per key, and a source edit that adds an import changes
 * a listed file, so a stale list always misses. Artifacts live in the owning package's build cache,
 * are immutable once named and outlive the per-call scope; test processes that miss together publish
 * identical bytes, and every rename is atomic, so a reader always sees a whole artifact.
 */
const cachedBundle = Effect.fn('SymmyC14ProductFixture.cachedBundle')(function* cachedBundle(input: {
  readonly arguments: (staging: string) => Effect.Effect<readonly string[], PlatformError | Schema.SchemaError>;
  readonly cache: string;
  readonly directory: string;
  readonly key: string;
  readonly name: 'owner' | 'substituted-owner';
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const list = path.join(
    input.cache,
    `${input.name}-${createHash('sha256').update(input.key).digest('hex').slice(0, 32)}.sources.json`,
  );
  const current = yield* fs.readFileString(list).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(SourceListSchema)),
    Effect.flatMap((sources) => sourceDigest({ directory: input.directory, key: input.key, sources })),
    Effect.option,
  );
  if (Option.isSome(current)) {
    const cached = path.join(input.cache, `${input.name}-${current.value}.mjs`);
    if (yield* fs.exists(cached)) {
      return cached;
    }
  }
  yield* fs.makeDirectory(input.cache, { recursive: true });
  const staging = yield* fs.makeTempDirectoryScoped({ directory: input.cache, prefix: `${input.name}-pending-` });
  const pending = path.join(staging, `${input.name}.mjs`);
  const metafile = path.join(staging, 'metafile.json');
  yield* bundle(
    [...(yield* input.arguments(staging)), ...bundleArguments, `--metafile=${metafile}`, `--outfile=${pending}`],
    input.directory,
  );
  const { inputs } = yield* Schema.decodeUnknownEffect(MetafileSchema)(yield* fs.readFileString(metafile));
  // The generated owner entry lives in the staging directory and is a pure function of the key.
  const sources = EffectArray.sort(
    Object.keys(inputs).filter((source) => !path.resolve(input.directory, source).startsWith(`${staging}${path.sep}`)),
    Order.String,
  );
  const artifact = path.join(
    input.cache,
    `${input.name}-${yield* sourceDigest({ directory: input.directory, key: input.key, sources })}.mjs`,
  );
  const pendingList = path.join(staging, 'sources.json');
  yield* fs.writeFileString(pendingList, yield* Schema.encodeEffect(SourceListSchema)(sources));
  yield* fs.rename(pending, artifact);
  yield* fs.rename(pendingList, list);
  return artifact;
});

export const buildProductOwner = Effect.fn('SymmyC14ProductFixture.buildOwner')(function* buildOwner(
  contract: OntosModuleDeploymentContract,
  /** A module bundled in place of the owner's API entry, for a proof that substitutes part of its composition. */
  apiModule?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = `${c14AppRoot}/verticals/${contract.deployment.appId}`;
  // Keep the native artifacts in their owning package scope for generated package self-imports, outside dist/:
  // a kept unit's outputs are never written.
  const cache = `${directory}/.cache/INTERNAL_C14_PRODUCT`;
  // The workspace pins esbuild. Each bundle resolves its imports in the owning package,
  // and the owner bundle embeds the marker.
  const { buildMarker } = contract.deployment;
  const ownerArtifact = yield* cachedBundle({
    arguments: Effect.fnUntraced(function* ownerEntry(staging: string) {
      const entry = path.join(staging, 'owner-entry.ts');
      const api = path.relative(staging, apiModule ?? path.join(directory, 'api/index.ts'));
      const marker = path.relative(staging, path.join(directory, 'shared/ultramodern-build.ts'));
      // Bundled inside its own package: only the actual owner's public server entry runs in this child.
      yield* fs.writeFileString(
        entry,
        `export { default as assembly } from ${yield* sourceLiteral(api)};\nexport { ultramodernApiMarker as marker } from ${yield* sourceLiteral(marker)};\n`,
      );
      return [entry, `--define:ULTRAMODERN_BUILD_MARKER=${yield* sourceLiteral(buildMarker)}`];
    }),
    cache,
    directory,
    key: buildMarker,
    name: apiModule === undefined ? 'owner' : 'substituted-owner',
  });
  return { ownerArtifact };
});

/**
 * A child's module key travels the way the host hands it to an owners process: once, on the private channel (file
 * descriptor 3), and never in the environment. A child given no key holds none, so its delegated calls fail closed.
 */
const productChildOptions = Effect.fn('SymmyC14ProductFixture.childOptions')(function* childOptions(
  appId: string,
  environment: Readonly<Record<string, string>>,
  moduleKey: Redacted.Redacted | undefined,
) {
  // With extendEnv, an explicit undefined removes the lane's baseline login from every other child.
  let assortmentDatabaseUrl: string | undefined;
  if (appId === 'assortment') {
    const assortment = yield* Config.schema(Schema.URLFromString, 'ASSORTMENT_DATABASE_URL');
    const clone = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(environment['DATABASE_URL']);
    assortment.hostname = clone.hostname;
    assortment.port = clone.port;
    assortment.pathname = clone.pathname;
    assortmentDatabaseUrl = assortment.href;
  }
  const additionalFds: Record<`fd${number}`, ChildProcess.AdditionalFdConfig> = {};
  const handover: Record<string, string> = {};
  if (moduleKey !== undefined) {
    additionalFds['fd3'] = {
      stream: Stream.make(yield* encodeModuleCredentialHandover({ [appId]: moduleKey }, [appId])),
      type: 'input',
    };
    handover[MODULE_CREDENTIAL_HANDOVER_VARIABLE] = 'fd3';
  }
  return {
    additionalFds,
    env: { ...environment, ...handover, ASSORTMENT_DATABASE_URL: assortmentDatabaseUrl },
    extendEnv: true,
  };
});

const readySchema = Schema.Struct({
  marker: OntosDeploymentIdentitySchema,
  port: Schema.Int,
  type: Schema.Literal('ready'),
});
const decodeOwnerReady = Schema.decodeUnknownOption(Schema.fromJsonString(readySchema));
/** The database identities an owner process may connect as besides the shared runtime role (DATABASE_URL). */
const ownerIdentityUrlKeys = [
  'ASSORTMENT_DATABASE_URL',
  'ASSORTMENT_WORKER_DATABASE_URL',
  'PARTY_REGISTRY_DATABASE_URL',
  'PARTY_REGISTRY_WORKER_DATABASE_URL',
] as const;

export const startProductOwner = Effect.fn('SymmyC14ProductFixture.startOwner')(function* startOwner(input: {
  readonly artifacts: Effect.Success<ReturnType<typeof buildProductOwner>>;
  readonly contract: OntosModuleDeploymentContract;
  readonly environment: Readonly<Record<string, string>>;
  /** The owner's own module key, handed over on its private channel; absent for an owner that calls no module. */
  readonly moduleKey?: Redacted.Redacted | undefined;
  readonly port: number;
  /** The fixture migrated its own Portal Auth realm and names it in `environment`. */
  readonly portalAuthRealm?: boolean;
  readonly prefix:
    | '/catalog-api'
    | '/commerce-cart-api'
    | '/commerce-search-api'
    | '/symmy-integration-api'
    | '/pricing-api'
    | '/party-registry-api'
    | '/privacy-api'
    | '/commerce-customer-context-api'
    | '/price-group-catalog-api'
    | '/inventory-api'
    | '/assortment-api'
    | '/availability-api'
    | '/tax-api'
    | '/commerce-market-catalog-api'
    | '/storefront-registry-api'
    | '/commerce-storefront-api-api'
    | '/payment-term-catalog-api'
    | '/content-api'
    | '/promotion-api';
}) {
  const started = yield* Clock.monotonicTimeNanos;
  // Unless a fixture brings its own realm, owners run native business routes against a clone without Portal Auth.
  const portalEnvironmentKeys =
    input.portalAuthRealm === true
      ? []
      : [
          'COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL',
          'COMMERCE_PORTAL_AUTH_DATABASE_URL',
          'COMMERCE_PORTAL_AUTH_SECRET',
          'COMMERCE_PORTAL_AUTH_URL',
        ];
  const args = [...portalEnvironmentKeys.flatMap((key) => ['-u', key]), process.execPath, receiverChild];
  const ownerEnvironment = { ...input.environment };
  // The child inherits this process's environment. Every owner identity the environment names but the fixture did
  // not set itself must reach the fixture's own database clone, never the database the environment was made for.
  const clone = yield* Schema.decodeUnknownEffect(Schema.URLFromString)(ownerEnvironment['DATABASE_URL']);
  for (const key of ownerIdentityUrlKeys) {
    const inherited = yield* Config.option(Config.schema(Schema.URLFromString, key));
    if (ownerEnvironment[key] === undefined && Option.isSome(inherited)) {
      const target = inherited.value;
      target.pathname = clone.pathname;
      target.hostname = clone.hostname;
      target.port = clone.port;
      ownerEnvironment[key] = target.href;
    }
  }
  const child = yield* ChildProcess.make('env', args, {
    ...(yield* productChildOptions(
      input.contract.deployment.appId,
      {
        ...ownerEnvironment,
        ONTOS_C14_OWNER_ARTIFACT: input.artifacts.ownerArtifact,
        ONTOS_C14_OWNER_PORT: String(input.port),
        ONTOS_C14_OWNER_PREFIX: input.prefix,
      },
      input.moduleKey,
    )),
    cwd: `${c14AppRoot}/verticals/${input.contract.deployment.appId}`,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const output = yield* Queue.unbounded<string>();
  // The transcript is evidence, not a log message. Redact before taking a diagnostic
  // tail so split credentials are never processed as two fragments.
  const transcript = yield* Ref.make('');
  const diagnostic = Ref.get(transcript).pipe(Effect.map(redactedDiagnostic));
  yield* Effect.forkScoped(
    child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Ref.update(transcript, (previous) => `${previous}${line}\n`).pipe(Effect.andThen(Queue.offer(output, line))),
      ),
    ),
  );
  yield* Effect.forkScoped(
    child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) => Ref.update(transcript, (previous) => previous + chunk)),
    ),
  );
  const nextReady = Effect.gen(function* nextReady() {
    for (;;) {
      const candidate = decodeOwnerReady(yield* Queue.take(output));
      if (Option.isSome(candidate)) {
        return candidate.value;
      }
    }
  });
  const ready = yield* nextReady.pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(30),
      orElse: () => diagnostic.pipe(Effect.flatMap((text) => unavailable(`Actual owner did not start: ${text}`))),
    }),
  );
  if (
    ready.port !== input.port ||
    ready.marker.buildMarker !== input.contract.deployment.buildMarker ||
    ready.marker.appId !== input.contract.deployment.appId
  ) {
    return yield* unavailable('The compiled owner receiver differs from its published deployment contract');
  }
  yield* Effect.logInfo({
    appId: input.contract.deployment.appId,
    event: 'native-product-owner-ready',
    startupSeconds: Number((yield* Clock.monotonicTimeNanos) - started) / 1e9,
  });
  const origin = `http://127.0.0.1:${ready.port}`;
  return { child, diagnostic, origin, output, transcript: Ref.get(transcript) };
});

/**
 * What the Shell gateway and every owner process recorded. A request the Shell refuses names its cause only in these
 * logs, so a refused admission prints them before the test fails.
 */
export const logOwnerDiagnostics = <Gateway, Failure, Requirements>(
  gatewayDiagnostics: Effect.Effect<Gateway, Failure, Requirements>,
  ownerDiagnostics: ReadonlyMap<string, Effect.Effect<string>>,
) =>
  Effect.all(
    [
      gatewayDiagnostics.pipe(Effect.flatMap((gateway) => Effect.logError({ gateway }))),
      ...[...ownerDiagnostics].map(([appId, diagnostic]) =>
        diagnostic.pipe(Effect.flatMap((message) => Effect.logError({ appId, message }))),
      ),
    ],
    { concurrency: 1, discard: true },
  );

export const encodeProductComposition = (snapshot: ActiveApplicationCompositionSnapshot) =>
  Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(snapshot);

const workerChild = `${c14AppRoot}/scripts/integration/support/symmy-c14-product-worker-child.mts`;

export const buildProductWorker = Effect.fn('SymmyC14ProductFixture.buildWorker')(function* buildWorker(
  contract: OntosModuleDeploymentContract,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The child imports the Symmy host name; the alias below binds it to the contract owner's own host.
  const directory = `${c14AppRoot}/verticals/${contract.deployment.appId}`;
  const cache = `${directory}/node_modules/.cache/INTERNAL_C14_PRODUCT`;
  const workerHost = workspace.resolve(`@app/${contract.deployment.appId}/outbox-worker-host`);
  const [entry, teardown] = yield* Effect.all(
    [fs.readFileString(workerChild), fs.readFileString(`${c14AppRoot}/scripts/outbox-worker-host-proof-teardown.mts`)],
    { concurrency: 2 },
  );
  const identity = createHash('sha256')
    .update(entry)
    .update(teardown)
    .update(contract.deployment.buildMarker)
    .digest('hex')
    .slice(0, 32);
  const publishedWorker = path.join(cache, `worker-${identity}.mjs`);
  if (yield* fs.exists(publishedWorker)) {
    return publishedWorker;
  }
  yield* fs.makeDirectory(cache, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({ directory: cache, prefix: 'worker-' });
  const artifact = path.join(temporary, 'worker.mjs');
  yield* bundle(
    [
      workerChild,
      ...bundleArguments,
      `--alias:@app/symmy-integration/outbox-worker-host=${workerHost}`,
      `--define:ULTRAMODERN_BUILD_MARKER=${yield* sourceLiteral(contract.deployment.buildMarker)}`,
      `--outfile=${artifact}`,
    ],
    directory,
  );
  yield* fs.rename(artifact, publishedWorker);
  return publishedWorker;
});

const decodeWorkerReady = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal('ready') })),
);

/**
 * An owner's Outbox Worker child, built by `buildProductWorker` for that owner's contract; the C14 worker is Symmy's.
 * Its module key, if any, is handed over on its private channel for `appId`, the module the worker serves.
 */
export const startProductWorker = Effect.fn('SymmyC14ProductFixture.startWorker')(function* startWorker(
  artifact: string,
  environment: Readonly<Record<string, string>>,
  moduleKey?: Redacted.Redacted,
  appId: 'commerce-search' | 'symmy-integration' = 'symmy-integration',
) {
  const child = yield* ChildProcess.make(process.execPath, [artifact], {
    ...(yield* productChildOptions(appId, { ...environment, ONTOS_C14_WORKER_APP_ID: appId }, moduleKey)),
    cwd: `${c14AppRoot}/verticals/${appId}`,
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const ready = yield* Deferred.make<boolean>();
  const diagnostic = yield* Ref.make('');
  const stderr = yield* Effect.forkScoped(
    child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) => Ref.update(diagnostic, (previous) => redactedDiagnostic(previous + chunk))),
    ),
  );
  const stdout = yield* Effect.forkScoped(
    child.stdout.pipe(
      Stream.decodeText(),
      Stream.tap((chunk) => Ref.update(diagnostic, (previous) => redactedDiagnostic(previous + chunk))),
      Stream.splitLines,
      Stream.filter((line) => Option.isSome(decodeWorkerReady(line))),
      Stream.runForEach(() => Deferred.succeed(ready, true)),
    ),
  );
  const notReady = (reason: string) =>
    Ref.get(diagnostic).pipe(Effect.flatMap((text) => unavailable(`Actual worker did not start (${reason}): ${text}`)));
  // The child emits readiness inside NodeRuntime.runMain, after it can handle SIGTERM.
  yield* Effect.raceFirst(
    Deferred.await(ready),
    child.exitCode.pipe(
      Effect.flatMap((code) =>
        Effect.all([Fiber.join(stdout), Fiber.join(stderr)], { concurrency: 2, discard: true }).pipe(
          Effect.andThen(notReady(`exited with code ${code}`)),
        ),
      ),
    ),
  ).pipe(Effect.timeoutOrElse({ duration: Duration.seconds(30), orElse: () => notReady('readiness timed out') }));
  return { child, diagnostic: Ref.get(diagnostic) };
});

/**
 * Simulates the lease a dead worker's delivery and in-flight effect would have held after a crash: makes the
 * original Symmy delivery claim due now and expires an active effect claim. A replacement worker can then recover
 * the exact original delivery without the suite waiting out the production leases.
 */
export const expireCrashedWorkerLeases = Effect.fn('SymmyC14ProductFixture.expireCrashedWorkerLeases')(
  function* expireLeases(admin: PgClient.PgClient, input: { readonly jobId: string; readonly tenantId: string }) {
    const deliveries = yield* admin<{ outbox_delivery_id: string }>`update core.outbox_deliveries d
    set claim_expires_at=case when d.status='processing' then clock_timestamp()-interval '1 second' else d.claim_expires_at end,
        available_at=case when d.status='pending' then least(d.available_at,clock_timestamp()) else d.available_at end
    from core.outbox_messages m
    where m.outbox_message_id=d.outbox_message_id and m.tenant_id=${input.tenantId}
      and m.topic='integration.symmy.job-admitted.v1'
      and d.worker_key='integration.symmy.execute-symmy-job'
      and m.payload_json->>'jobId'=${input.jobId}
      and d.status in ('pending','processing')
    returning d.outbox_delivery_id`;
    const effects = yield* admin<{ effect_id: string }>`update symmy_integration.job_effects
    set lease_until=clock_timestamp()-interval '1 second'
    where tenant_id=${input.tenantId} and job_id=${input.jobId}
      and state='attempting' and lease_until > clock_timestamp()
    returning effect_id`;
    return { deliveries, effects };
  },
);

/**
 * Waits for the worker's current delivery attempt to finish (successful or declared failure) before a test
 * simulates lease expiry. Owner requests already in flight keep their original claim until they finish; expiring the
 * claim first would turn those completions into recorded authorization denials for valid work.
 */
export const awaitDeliveryAttemptSettled = Effect.fn('SymmyC14ProductFixture.awaitDeliveryAttemptSettled')(
  function* awaitAttempt(admin: PgClient.PgClient, input: { readonly jobId: string; readonly tenantId: string }) {
    return yield* admin<{ status: string }>`select d.status
      from core.outbox_deliveries d
      join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
      where m.tenant_id=${input.tenantId}
        and m.topic='integration.symmy.job-admitted.v1'
        and d.worker_key='integration.symmy.execute-symmy-job'
        and m.payload_json->>'jobId'=${input.jobId}
        and d.status in ('pending','processing')
    `.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(Duration.millis(50)),
        until: (rows) => rows.length === 1 && rows[0]?.status === 'pending',
      }),
      Effect.timeout(Duration.seconds(20)),
    );
  },
);
