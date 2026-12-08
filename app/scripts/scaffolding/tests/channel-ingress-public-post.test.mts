import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeServices } from '@effect/platform-node';
import { Cause, Effect, Predicate, Schema } from 'effect';
import type { Scope } from 'effect';
import { expect, it } from 'effect-rstest';

import { channelIngressViolations } from '../../channel-ingress-boundary.mts';
import {
  channelGatewayHostComposition,
  channelGatewayHostImports,
  renderEndpointIngressContract,
} from '../channel-ingress/templates.mts';
import type { ChannelIngressEndpoint, ChannelIngressGroupNames } from '../channel-ingress/templates.mts';
import { runScaffoldEffect } from '../cli.mts';
import { snapshotTree, write } from './fixture-files.mts';

/*
 * A public read whose question is free text, such as a storefront search, states it as the strict JSON body of a POST:
 * the generator publishes it behind the same boundary as a public GET read, refusing an undeclared URL parameter as a
 * public GET read does, with a body that refuses undeclared members.
 */

const appRoot = path.resolve(import.meta.dirname, '../../..');
const slug = 'commerce-storefront-api';
const verticalPath = `verticals/${slug}`;
const contractsPath = `packages/${slug}-contracts`;
const ingressPath = `${verticalPath}/api/ingress`;
const ignored = ['node_modules'];
const seamModules = [
  'channel-admission.ts',
  'channel-concurrency.ts',
  'channel-routes.ts',
  'channel-telemetry.ts',
  'customer-session.ts',
  'http-error-seam.ts',
  'owner-outcome-mapping.ts',
  'request-identity-seam.ts',
];
const handWrittenContracts = [
  'error-catalogue.ts',
  'index.ts',
  'notices.ts',
  'price.ts',
  'problems.ts',
  'request-headers.ts',
];
const generatedDependencies = [
  '@app/commerce-customer-context-contracts',
  '@app/gateway-principal-verifier',
  '@app/storefront-registry-contracts',
  '@effect/platform-node',
];

const read = (relative: string) => Effect.promise(async () => await readFile(path.join(appRoot, relative), 'utf-8'));
const copy = (root: string, relative: string) =>
  Effect.promise(async () => {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await cp(path.join(appRoot, relative), path.join(root, relative));
  });

/** The unit before its first route: every generated slot empty and the generated host attachments removed. */
const emptiedSlots = (source: string) =>
  source.replaceAll(
    /(?<open>^[ \t]*\/\/ <(?<slot>generated-[a-z-]+)>\n)[\s\S]*?(?<close>^[ \t]*\/\/ <\/\k<slot>>)/gmu,
    '$<open>$<close>',
  );
const pristineRuntime = (source: string) =>
  emptiedSlots(source)
    .replace(/^const leaveJsonBodyToHttpApi = [\s\S]*?^\};\n/mu, '')
    .replace(channelGatewayHostImports, '')
    .replace(channelGatewayHostComposition, '')
    .replace(
      /defineEffectBff\(\{\n {4}api: (?<api>\w+),[\s\S]*?Layer\.provide\(\n {8}(?<handlers>[\s\S]*?),\n {6}\),\n {4}\),\n {2}\}\);/u,
      (_match, api: string, handlers: string) =>
        `assembleEffectBffRuntime({\n    api: ${api},\n    handlers: ${handlers.replaceAll('\n    ', '\n')},\n  });`,
    )
    .replace(
      /import \{ (?<names>[^}]*), defineEffectBff \}/u,
      "import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';\nimport { $<names> }",
    )
    .replace(/ = \(\s*channelGatewayDependencies[\s\S]*?\) =>/u, ' = () =>')
    .replace(
      /Layer\.mergeAll\(\s*runtimeObservabilityLive,\s*RequestSchemaProblemLive,\s*channelGatewayDependencies[^)]*\)/u,
      'Layer.mergeAll(runtimeObservabilityLive, RequestSchemaProblemLive)',
    );

const writePristineVertical = Effect.fn(function* writePristineVertical(root: string) {
  yield* write(root, 'package.json', '{ "name": "fixture", "private": true }\n');
  yield* write(root, 'topology/reference-topology.json', yield* read('topology/reference-topology.json'));
  for (const file of ['vertical.manifest.ts', 'vertical.registration.ts', 'shared/api.ts']) {
    yield* write(root, `${verticalPath}/${file}`, emptiedSlots(yield* read(`${verticalPath}/${file}`)));
  }
  yield* write(root, `${verticalPath}/api/index.ts`, pristineRuntime(yield* read(`${verticalPath}/api/index.ts`)));
  yield* copy(root, `${verticalPath}/shared/ultramodern-build.ts`);
  yield* copy(root, `${verticalPath}/shared/ultramodern-build.json`);
  for (const module of seamModules) {
    yield* copy(root, `${ingressPath}/${module}`);
  }
  const packageJson = (yield* read(`${verticalPath}/package.json`))
    .split('\n')
    .filter((line) => !generatedDependencies.some((name) => line.includes(`"${name}"`)))
    .join('\n');
  yield* write(root, `${verticalPath}/package.json`, packageJson);
  yield* write(
    root,
    `${verticalPath}/tsconfig.json`,
    `${JSON.stringify({ extends: '../../tsconfig.base.json', include: ['api', 'shared'], references: [] }, null, 2)}\n`,
  );
  for (const file of handWrittenContracts) {
    yield* copy(root, `${contractsPath}/src/${file}`);
  }
  // The contract package as it stands, without the exports of the generated contracts and of any search group.
  const contractsManifest = (yield* read(`${contractsPath}/package.json`))
    .split('\n')
    .filter((line) => !/"\.\/(?:channel-boundary|channel-request|search)"/u.test(line))
    .join('\n')
    .replace(/,(?=\s*\})/u, '');
  yield* write(root, `${contractsPath}/package.json`, contractsManifest);
});

const withFixture = <Value, Failure>(run: (root: string) => Effect.Effect<Value, Failure, Scope.Scope>) =>
  Effect.scoped(
    Effect.acquireRelease(
      Effect.promise(async () => await mkdtemp(path.join(tmpdir(), 'ontos-channel-ingress-post-'))),
      (root) => Effect.promise(async () => await rm(root, { force: true, recursive: true })),
    ).pipe(Effect.tap(writePristineVertical), Effect.flatMap(run)),
  );

const scaffold = (root: string, argumentsList: readonly string[]) =>
  runScaffoldEffect('channel-ingress', argumentsList, { workspaceRoot: root }).pipe(Effect.provide(NodeServices.layer));
const refusal = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.flip(Effect.sandbox(effect)).pipe(Effect.map((cause) => String(Cause.squash(cause))));

const searchGroup = ['--vertical', slug, '--route-group', 'search', '--channels', 'B2C'];
const publicFlag = '--public-endpoints';
const searchArguments = [
  ...searchGroup,
  publicFlag,
  'list=POST:search/list,full=POST:search/full,suggestions=POST:search/suggestions',
];
const strictBody = ".annotate(HttpApi.PayloadParseOptions, { onExcessProperty: 'error' })";
const redactedQuestion = ".annotate(HttpApi.RedactedNames, { headers: ['x-correlation-id'], query: [/^/u] })";

/** Resolves every dependency as the installed workspace does, with the fixture's own contract package. */
const linkDependencies = Effect.fn(function* linkDependencies(root: string) {
  const link = (target: string, name: string) =>
    Effect.promise(async () => {
      await mkdir(path.dirname(path.join(root, 'node_modules', name)), { recursive: true });
      await symlink(target, path.join(root, 'node_modules', name));
    });
  const installed = path.join(appRoot, verticalPath, 'node_modules');
  const names = yield* Effect.promise(async () => await readdir(installed));
  for (const name of names.filter((entry) => entry !== '@app' && entry !== '@effect' && entry !== '@types')) {
    yield* link(path.join(installed, name), name);
  }
  yield* link(path.join(appRoot, 'node_modules', '@types', 'node'), '@types/node');
  yield* link(path.join(appRoot, 'node_modules', '@effect', 'platform-node'), '@effect/platform-node');
  for (const name of [
    'assortment-storefront-contracts',
    'commerce-customer-context-contracts',
    'core-runtime',
    'gateway-principal-verifier',
    'pricing-contracts',
    'shared-contracts',
    'storefront-registry-contracts',
  ]) {
    yield* link(path.join(appRoot, 'packages', name), `@app/${name}`);
  }
  yield* link(path.join(root, contractsPath), `@app/${slug}-contracts`);
  yield* Effect.promise(
    async () => await cp(path.join(appRoot, 'tsconfig.base.json'), path.join(root, 'tsconfig.base.json')),
  );
});

const typecheckGenerated = Effect.fn(function* typecheckGenerated(root: string) {
  yield* linkDependencies(root);
  yield* write(
    root,
    'tsconfig.generated.json',
    `${JSON.stringify({
      compilerOptions: { noEmit: true, skipLibCheck: true },
      extends: './tsconfig.base.json',
      include: [
        `${verticalPath}/api/**/*.ts`,
        `${verticalPath}/server/**/*.ts`,
        `${verticalPath}/shared/**/*.ts`,
        `${verticalPath}/vertical.manifest.ts`,
        `${verticalPath}/vertical.registration.ts`,
        `${contractsPath}/src/**/*.ts`,
      ],
    })}\n`,
  );
  const compilation = spawnSync(path.join(appRoot, 'node_modules', '.bin', 'tsc'), ['-p', 'tsconfig.generated.json'], {
    cwd: root,
    encoding: 'utf-8',
  });
  expect(compilation.status, `${compilation.stdout}${compilation.stderr}`).toBe(0);
});

it.live(
  'channel ingress generates public POST reads with a strict JSON body and no accepted URL parameter',
  () =>
    withFixture(
      Effect.fn(function* publicPostReads(root) {
        yield* scaffold(root, searchArguments);
        const file = (relative: string) =>
          Effect.promise(async () => await readFile(path.join(root, relative), 'utf-8'));

        const contract = yield* file(`${contractsPath}/src/search.ts`);
        for (const [name, prefix] of [
          ['list', 'StorefrontSearchList'],
          ['full', 'StorefrontSearchFull'],
          ['suggestions', 'StorefrontSearchSuggestions'],
        ] as const) {
          expect(contract).toContain(`HttpApiEndpoint.post('${name}', '/storefront/v1/search/${name}'`);
          expect(contract).toContain(`payload: ${prefix}RequestSchema,`);
          expect(contract).toContain(`export const ${prefix}ResponseSchema`);
        }
        // Every body refuses an undeclared member, whatever the composing API states.
        expect(contract.split(strictBody)).toHaveLength(4);
        // The question is never a query selector or a path selector of the URL: an undeclared parameter is refused.
        for (const prefix of ['StorefrontSearchList', 'StorefrontSearchFull', 'StorefrontSearchSuggestions']) {
          expect(contract).toContain(`export const ${prefix}QuerySchema = Schema.Record(Schema.String, Schema.Never);`);
          expect(contract).toContain(`query: ${prefix}QuerySchema,`);
        }
        expect(contract).not.toMatch(/params:/u);
        expect(contract).not.toMatch(/ParamsSchema/u);
        expect(contract).toContain('never in the URL, a header or a log');

        const handlers = yield* file(`${ingressPath}/search-ingress.ts`);
        expect(handlers).toContain("access: 'read'");
        for (const name of ['list', 'full', 'suggestions']) {
          expect(handlers).toContain(`publicRead({ channels: ['B2C'], routeKey: 'search.${name}' }`);
        }
        expect(handlers).not.toMatch(/customer/u);
        expect(yield* file(`${verticalPath}/shared/api.ts`)).toContain('.addHttpApi(SearchChannelApi)');
        expect(yield* file(`${verticalPath}/api/index.ts`)).toContain('searchChannelIngressLive,');
        // The server guard keeps a bounded JSON body for every published POST, so the route can read its question.
        expect(yield* file(`${verticalPath}/server/modern.server.ts`)).toContain(
          "return method === 'POST' || method === 'PUT'",
        );
        expect(
          channelIngressViolations(new Map(Object.entries(yield* snapshotTree(root, ignored))), verticalPath, slug),
        ).toEqual([]);

        yield* typecheckGenerated(root);
      }),
    ),
  { timeout: 240_000 },
);

/*
 * Serves the generated search group as the edge composes it, with strict codecs and a boundary that answers a refusal of
 * the generated codecs as the edge's boundary does, as \`REQUEST_INVALID\`. It records the request's server span with
 * every header captured and without the edge's own redaction, so only the generated contract keeps the question out of
 * it. It runs beside the generated contract, so it is fixture source.
 */
const searchQuestionProbe = `import { Context, Effect, Layer, Tracer } from 'effect';
import { HttpMiddleware, HttpRouter, HttpServer } from 'effect/http';
import { HttpApi, HttpApiBuilder, HttpApiError } from 'effect/http-api';

import { StorefrontChannelBoundary } from '../${contractsPath}/src/channel-boundary.ts';
import { makeStorefrontProblem } from '../${contractsPath}/src/problems.ts';
import { SearchChannelApi } from '../${contractsPath}/src/search.ts';

const api = HttpApi.make('SearchQuestionProbe')
  .addHttpApi(SearchChannelApi)
  .annotate(HttpApi.ParseOptions, { onExcessProperty: 'error' });
const names = ['list', 'full', 'suggestions'];

export const run = async (correlation, question) => {
  const handled = [];
  const refusals = [];
  const spans = [];
  const boundary = Layer.succeed(StorefrontChannelBoundary, (operation) =>
    operation.pipe(
      Effect.catch((error) => {
        refusals.push(HttpApiError.HttpApiSchemaError.is(error) ? error.kind : 'other');
        return makeStorefrontProblem({ code: 'REQUEST_INVALID' }, 'probe').pipe(Effect.flatMap(Effect.fail));
      }),
    ),
  );
  const group = HttpApiBuilder.group(api, 'search', (handlers) =>
    names.reduce(
      (current, name) => current.handle(name, () => Effect.sync(() => handled.push(name)).pipe(Effect.as({}))),
      handlers,
    ),
  );
  const web = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(api).pipe(
      Layer.provide(group.pipe(Layer.provide(boundary))),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  );
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  const context = Context.make(Tracer.Tracer, tracer).pipe(Context.add(HttpMiddleware.TracerHeaderFilter, () => true));
  const answers = [];
  for (const name of names) {
    for (const search of [\`?query=\${question}\`, '']) {
      const response = await web.handler(
        new Request(\`https://edge.invalid/storefront/v1/search/\${name}\${search}\`, {
          body: '{}',
          headers: { 'content-type': 'application/json', 'x-correlation-id': correlation },
          method: 'POST',
        }),
        context,
      );
      const answer = { name, refused: search !== '', status: response.status };
      answers.push(response.status === 200 ? answer : { ...answer, code: (await response.json()).code });
    }
  }
  await web.dispose();
  return { answers, handled, refusals, spans: JSON.stringify(spans.map((span) => [...span.attributes])) };
};
`;

const SearchQuestionProbeSchema = Schema.Struct({
  run: Schema.declare((value): value is (correlation: string, question: string) => Promise<object> =>
    Predicate.isFunction(value),
  ),
});
const SearchQuestionAnswersSchema = Schema.Struct({
  answers: Schema.Array(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      name: Schema.String,
      refused: Schema.Boolean,
      status: Schema.Number,
    }),
  ),
  handled: Schema.Array(Schema.String),
  refusals: Schema.Array(Schema.String),
  spans: Schema.String,
});

it.live(
  'a generated public POST read refuses any URL parameter and keeps it and a supplied correlation out of its server span',
  () =>
    withFixture(
      Effect.fn(function* generatedPublicPost(root) {
        yield* scaffold(root, searchArguments);
        yield* linkDependencies(root);
        const probeFile = path.join(root, 'probe', 'search-question.mts');
        yield* write(root, path.relative(root, probeFile), searchQuestionProbe);
        const probe = yield* Schema.decodeUnknownEffect(SearchQuestionProbeSchema)(
          yield* Effect.promise(() => import(pathToFileURL(probeFile).href)),
        );
        // A correlation a caller chose, or a URL parameter the read refuses, can repeat the question; the platform
        // records every header and the URL in this probe. Only the request with a URL parameter is refused, and Search
        // is never asked it.
        const correlation = 'canary-correlation-5d1e';
        const question = 'canary-url-question-8b3f';
        const answered = yield* Schema.decodeUnknownEffect(SearchQuestionAnswersSchema)(
          yield* Effect.promise(async () => await probe.run(correlation, question)),
        );
        const names = ['list', 'full', 'suggestions'];
        expect(answered.answers).toEqual(
          names.flatMap((name) => [
            { code: 'REQUEST_INVALID', name, refused: true, status: 400 },
            { name, refused: false, status: 200 },
          ]),
        );
        expect(answered.refusals).toEqual(['Query', 'Query', 'Query']);
        expect(answered.handled).toEqual(names);
        expect(answered.spans).toContain('http.request.header.x-correlation-id');
        expect(answered.spans).not.toContain(correlation);
        expect(answered.spans).toContain('"url.query","query=REDACTED"');
        expect(answered.spans).not.toContain(question);
      }),
    ),
  { timeout: 240_000 },
);

it.live('channel ingress refuses a public change, an undeclared public POST and a mixed group without writing', () =>
  withFixture(
    Effect.fn(function* refusesPublicPost(root) {
      const before = yield* snapshotTree(root, ignored);
      const cases = [
        [[publicFlag, 'list=PUT:search/list'], /public endpoint is a GET read or a POST read/u],
        [[publicFlag, 'list=POST:search/list,find=POST:search/find'], /must declare 'search\.find'/u],
        [[publicFlag, 'list=POST:search/list', '--endpoints', 'full=POST:search/full'], /either/u],
        [[publicFlag, 'list=POST:search/../list'], /endpoint/u],
      ] as const;
      for (const [flags, expected] of cases) {
        expect(yield* refusal(scaffold(root, [...searchGroup, ...flags])), flags.join(' ')).toMatch(expected);
        expect(yield* snapshotTree(root, ignored)).toEqual(before);
      }
    }),
  ),
);

const groupNames = (
  access: ChannelIngressGroupNames['access'],
  endpoints: readonly ChannelIngressEndpoint[],
): ChannelIngressGroupNames => ({
  access,
  apiRoot: 'api',
  camel: 'search',
  channels: ['B2C'],
  contractsPackage: `@app/${slug}-contracts`,
  endpoints,
  group: 'search',
  moduleId: 'commerce.storefront-api',
  pascal: 'Search',
});

it('channel ingress makes only a public read body strict and renders customer changes as before', () => {
  const customer = renderEndpointIngressContract(
    groupNames('customer', [
      { method: 'POST', name: 'add', path: 'search/add' },
      { method: 'PUT', name: 'update', path: 'search/:entryId' },
    ]),
  );
  expect(customer).not.toContain('PayloadParseOptions');
  expect(customer).not.toContain('RedactedNames');
  const publicReads = renderEndpointIngressContract(
    groupNames('public', [
      { method: 'POST', name: 'list', path: 'search/list' },
      { method: 'POST', name: 'full', path: 'search/full' },
      { method: 'POST', name: 'suggestions', path: 'search/suggestions' },
    ]),
  );
  expect(publicReads.split('PayloadParseOptions')).toHaveLength(4);
  expect(publicReads.split(strictBody)).toHaveLength(4);
  expect(publicReads.split(redactedQuestion)).toHaveLength(4);
  const publicGet = renderEndpointIngressContract(
    groupNames('public', [{ method: 'GET', name: 'read', path: 'search/read' }]),
  );
  expect(publicGet).toContain('QuerySchema = Schema.Struct({});');
  expect(publicGet).not.toContain('RedactedNames');
});
