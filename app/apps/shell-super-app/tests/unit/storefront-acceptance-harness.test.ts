import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, DateTime, Effect, Exit, FileSystem, Option, Path, Record, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontDeploymentProfileSchema } from '@app/storefront-foundation/host';
import { machinePaths, withoutMachinePaths } from '../support/storefront-acceptance/browser-session.ts';
import { DeploymentStartupFailure, allocatePorts } from '../support/storefront-acceptance/deployments.ts';
import {
  deploymentFixtures,
  substitutedSeeds,
  substitutionsOfFixtures,
} from '../support/storefront-acceptance/fixtures.ts';
import { localizedRead, madeBy } from '../support/storefront-acceptance/callers.ts';
import {
  BROWSER_RESULT_FILE,
  browserTestName,
  browserTestsOf,
  ingestBrowserResult,
  testsOfRun,
} from '../support/storefront-acceptance/browser-result.ts';
import type { BrowserTest } from '../support/storefront-acceptance/browser-result.ts';
import { deploymentProfileOf } from '../support/storefront-acceptance/profiles.ts';
import { ExchangeSchema } from '../support/storefront-acceptance/exchange.ts';
import type { RelayedCall } from '../support/storefront-acceptance/owner-relay.ts';
import { recordRaw } from '../support/storefront-acceptance/raw-http.ts';
import { openRecorder } from '../support/storefront-acceptance/recorder.ts';
import { REPORT_DIRECTORY_MARKER, prepareReportDirectory } from '../support/storefront-acceptance/report-directory.ts';
import { appDirectory } from '../support/storefront-acceptance/repository.ts';
import { declaredContentIds, resourceAnswer } from '../support/storefront-acceptance/runners/page-answer.ts';
import { scenarioRegistry } from '../support/storefront-acceptance/scenarios.ts';

const net = process.getBuiltinModule('node:net');
const { join } = path;

const identity = {
  applicationUuid: '0b7e3a52-2c1f-4d0e-9d27-1a2b3c4d5e6f',
  marketId: '7d3c5f10-8a64-4b1e-a2d9-5e6f7a8b9c0d',
  sellingLegalEntityId: '3f2e1d0c-9b8a-4c7d-8e6f-5a4b3c2d1e0f',
  tenantId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
};
const endpoints = {
  apiBaseUrl: 'http://localhost:41000/commerce-storefront-api-api',
  tokenUrl: 'http://localhost:41001/api/auth/oauth2/token',
};

const temporaryDirectory = () => mkdtempSync(join(tmpdir(), 'acceptance-guard-'));

const holdPort = (port: number) =>
  Effect.callback<() => void>((resume) => {
    const server = net.createServer();
    server.listen(port, '127.0.0.1', () => {
      resume(Effect.succeed(() => server.close()));
    });
  });

const firstVisit = (status: BrowserTest['status'], trace?: string): BrowserTest => ({
  project: 'chromium',
  status,
  test: 'storefront.spec.ts › the storefront › serves the first visit',
  ...Record.getSomes({ trace: Option.fromUndefinedOr(trace) }),
});

/** A finished run of one test with the attempts given. */
const finished = (attempts: Parameters<typeof testsOfRun>[0]['report']['run']['results'][number]['attempts']) => ({
  projectRoot: '/repository/app',
  report: {
    run: {
      results: [
        {
          attempts,
          file: 'tests/storefront.spec.ts',
          id: 'first',
          selected: true,
          status: attempts.length === 0 ? ('interrupted' as const) : ('passed' as const),
          targetId: 'chromium',
          titlePath: ['the storefront', 'serves the first visit'],
        },
      ],
    },
  },
  traces: new Map(attempts.length === 0 ? [] : [['first', 'traces/first.md']]),
});

/** What the pass-through keeps of one answer, sent at the given time and over 20 ms later. */
const answeredAt = (sentAtMs: number) => ({
  body: 'ok',
  bytes: new TextEncoder().encode('ok'),
  chunks: [],
  endAtMs: 20,
  firstByteAtMs: 1,
  headers: [],
  sentAtMs,
  status: 200,
  statusText: 'OK',
});

/** A token of no key: only its subject is read. */
const bearerOf = (subject: string) => {
  const claims = Buffer.from(JSON.stringify({ sub: subject })).toString('base64url');
  return ['Bearer head', claims, 'sig'].join('.');
};

/** One call the pass-through saw at the given time, whose answer carries a secret of the run. */
const relayedAt = (at: number, requestPath: string, principalId = 'own-client'): RelayedCall => ({
  at,
  request: {
    headers: { authorization: bearerOf(principalId), 'x-correlation-id': `page-${at}` },
    host: 'localhost:2',
    method: 'GET',
    path: requestPath,
    port: 2,
  },
  response: { ...answeredAt(at), body: 'a-run-secret of the owner' },
});

/** One owner call carrying the given authorization. */
const calledWith = (authorization?: string): RelayedCall => ({
  ...relayedAt(1, '/read'),
  request: {
    headers: authorization === undefined ? {} : { authorization },
    host: 'localhost:2',
    path: '/read',
    port: 2,
  },
});
it.layer(NodeServices.layer)((suite) => {
  suite.effect('the profile of every deployment fixture is valid by the foundation schema, not by a copy of it', () =>
    Effect.gen(function* validateProfiles() {
      for (const fixture of deploymentFixtures) {
        const profile = deploymentProfileOf(fixture, identity, endpoints);
        const decoded = yield* Schema.decodeUnknownEffect(StorefrontDeploymentProfileSchema)(profile);
        expect(decoded.application.storefrontAppId).toBe(fixture.appId);
        expect(decoded.approvedHosts.map(({ host }) => host)).toEqual([...fixture.hosts]);
      }
    }),
  );

  suite.effect(
    'a profile with an unknown property or an http origin of a *.localhost host is refused by the schema',
    () =>
      Effect.gen(function* rejectInvalidProfiles() {
        const [fixture] = deploymentFixtures;
        expect(fixture).toBeDefined();
        if (fixture === undefined) {
          return;
        }
        const profile = deploymentProfileOf(fixture, identity, endpoints);
        expect(
          yield* Effect.flip(
            Schema.decodeUnknownEffect(StorefrontDeploymentProfileSchema)(
              { ...profile, surprise: 1 },
              { onExcessProperty: 'error' },
            ),
          ),
        ).toBeInstanceOf(Schema.SchemaError);
        const insecure = {
          ...profile,
          approvedHosts: profile.approvedHosts.map(({ host }) => ({ host, origin: `http://${host}` })),
        };
        expect(
          yield* Effect.flip(Schema.decodeUnknownEffect(StorefrontDeploymentProfileSchema)(insecure)),
        ).toBeInstanceOf(Schema.SchemaError);
      }),
  );

  suite.effect(
    'the report directory guard refuses the checkout, its parents, the file system root and an unmarked directory',
    () =>
      Effect.gen(function* refused() {
        const parent = join(appDirectory, '..');
        for (const directory of [appDirectory, parent, '/', join(appDirectory, 'apps')]) {
          const exit = yield* Effect.exit(prepareReportDirectory(directory, appDirectory));
          expect(Exit.isFailure(exit), directory).toBe(true);
        }
      }),
  );

  suite.effect(
    'the report directory guard empties a directory below the temporary directory and marks it as its own',
    () =>
      Effect.gen(function* emptied() {
        const directory = temporaryDirectory();
        writeFileSync(join(directory, 'old.txt'), 'old');
        yield* prepareReportDirectory(directory, appDirectory);
        const fileSystem = yield* FileSystem.FileSystem;
        expect(yield* fileSystem.exists(join(directory, 'old.txt'))).toBe(false);
        expect(yield* fileSystem.exists(join(directory, REPORT_DIRECTORY_MARKER))).toBe(true);
        // Run again: the marker now says the directory is the harness's own.
        writeFileSync(join(directory, 'second.txt'), 'x');
        yield* prepareReportDirectory(directory, appDirectory);
        expect(yield* fileSystem.exists(join(directory, 'second.txt'))).toBe(false);
      }),
  );

  suite.effect('a directory outside the temporary directory is cleared only when it carries the marker', () =>
    Effect.gen(function* marked() {
      const fileSystem = yield* FileSystem.FileSystem;
      // A scratch directory below the checkout's cache directory stands for a developer's own directory.
      const own = join(appDirectory, '.cache', `acceptance-guard-${globalThis.crypto.randomUUID()}`);
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, 'keep.txt'), 'mine');
      const refusal = yield* Effect.exit(prepareReportDirectory(own, appDirectory));
      expect(Exit.isFailure(refusal)).toBe(true);
      expect(yield* fileSystem.exists(join(own, 'keep.txt'))).toBe(true);
      writeFileSync(join(own, REPORT_DIRECTORY_MARKER), 'marker');
      yield* prepareReportDirectory(own, appDirectory);
      expect(yield* fileSystem.exists(join(own, 'keep.txt'))).toBe(false);
      yield* fileSystem.remove(own, { force: true, recursive: true });
    }),
  );

  suite.effect('ports are distinct, and a port the base names that is taken is a typed failure that says so', () =>
    Effect.gen(function* ports() {
      const free = yield* allocatePorts(3);
      expect(new Set(free).size).toBe(3);
      const release = yield* holdPort(free[0] ?? 0);
      const reason = yield* allocatePorts(1).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { ONTOS_STOREFRONT_ACCEPTANCE_PORT_BASE: String(free[0]) } }),
        ),
        Effect.flip,
        Effect.ensuring(Effect.sync(release)),
      );
      expect(reason).toBeInstanceOf(DeploymentStartupFailure);
      expect(reason).toMatchObject({ port: free[0] });
    }),
  );

  // E1-F02: a browser row cites the owner calls made while its test ran, which the result's own clock bounds
  suite.effect(
    'a finished run becomes named tests with their time and trace; one that never started states neither',
    () =>
      Effect.gen(function* finishedRun() {
        const paths = yield* Path.Path;
        const startedAt = '2026-12-13T00:00:01.000Z';
        const fromMs = DateTime.toEpochMillis(DateTime.makeUnsafe(startedAt));
        expect(testsOfRun(finished([{ durationMs: 250, startedAt }]), paths)).toEqual([
          { ...firstVisit('passed', '/repository/app/traces/first.md'), ran: { fromMs, toMs: fromMs + 250 } },
        ]);
        expect(testsOfRun(finished([]), paths)).toEqual([firstVisit('failed')]);
      }),
  );

  suite.effect('a written result is read back by name; garbage is not a result', () =>
    Effect.sync(() => {
      const tests = Option.getOrThrow(browserTestsOf(JSON.stringify({ tests: [firstVisit('passed')] })));
      expect(tests).toEqual([firstVisit('passed')]);
      expect(browserTestName(firstVisit('passed'))).toBe(
        '[chromium] storefront.spec.ts › the storefront › serves the first visit',
      );
      expect(Option.isNone(browserTestsOf('<html>'))).toBe(true);
      expect(Option.isNone(browserTestsOf('{"tests":"x"}'))).toBe(true);
    }),
  );

  suite.effect(
    'ingesting a result copies it and its trace into the run directory and names the trace as an artifact',
    () =>
      Effect.gen(function* ingested() {
        const trace = join(temporaryDirectory(), 'trace.md');
        const target = temporaryDirectory();
        writeFileSync(trace, '# ✓ serves the first visit\n<home>');
        const fileSystem = yield* FileSystem.FileSystem;
        const tests = yield* ingestBrowserResult(target, [firstVisit('passed', trace)]);
        const artifact = Option.getOrThrow(tests[0]?.artifact ?? Option.none());
        expect(artifact).toMatchObject({ kind: 'BROWSER_TRACE', project: 'chromium', testStatus: 'passed' });
        expect(yield* fileSystem.exists(join(target, artifact.file))).toBe(true);
        // The copy names the trace where it now is.
        expect(browserTestsOf(yield* fileSystem.readFileString(join(target, BROWSER_RESULT_FILE)))).toEqual(
          Option.some([firstVisit('passed', artifact.file)]),
        );

        const untraced = yield* ingestBrowserResult(temporaryDirectory(), [firstVisit('passed')]);
        expect(Option.isNone(untraced[0]?.artifact ?? Option.none())).toBe(true);
        const failedRun = yield* ingestBrowserResult(temporaryDirectory(), [firstVisit('failed', trace)]);
        expect(Option.getOrThrow(failedRun[0]?.artifact ?? Option.none())).toMatchObject({ testStatus: 'failed' });
      }),
  );

  suite.effect(
    'every substituted seed has a description and rationale, and a row that reads its fixtures lists the seeds',
    () =>
      Effect.sync(() => {
        for (const seed of Object.values(substitutedSeeds)) {
          expect(seed.description.trim()).not.toBe('');
          expect(seed.why.trim()).not.toBe('');
        }
        const h01 = scenarioRegistry.find(({ id }) => id === 'H-01');
        expect(substitutionsOfFixtures(h01?.fixtures ?? [])).toEqual(
          expect.arrayContaining(['market-catalog-sql', 'registry-sql']),
        );
        expect(substitutionsOfFixtures([])).toEqual([]);
      }),
  );

  // E1-F02: the owner side of a page is what the pass-through saw while that page was answered
  suite.effect('an exchange of a deployment names the owner calls made while it was answered, and no other', () =>
    Effect.gen(function* ownerCalls() {
      const directory = temporaryDirectory();
      const calls = [
        relayedAt(999, '/before'),
        relayedAt(1000, '/first'),
        relayedAt(1010, '/of-another-deployment', 'other-client'),
        relayedAt(1020, '/last'),
        relayedAt(1021, '/after'),
      ];
      const recorder = yield* openRecorder(directory, ['a-run-secret'], new Map([[1, 'own-client']]), () => calls);
      const meta = { caller: 'the harness', note: 'a recorded read' };
      const fileSystem = yield* FileSystem.FileSystem;
      const read = Effect.fn(function* read(port: number) {
        const artifact = yield* recorder.recordRaw(
          'E1-01',
          { host: `shop-cs.localhost:${port}`, path: '/', port },
          answeredAt(1000),
          meta,
        );
        const text = yield* fileSystem.readFileString(join(directory, artifact.file));
        return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ExchangeSchema))(text);
      });

      const page = yield* read(1);
      expect(page.ownerCalls?.map((made) => [made.path, made.afterMs, made.correlation])).toEqual([
        ['/first', 0, 'page-1000'],
        ['/last', 20, 'page-1020'],
      ]);
      expect(page.ownerCalls?.[0]?.bodyExcerpt).toBe('[redacted] of the owner');
      // A call of the edge itself has no owner side of its own.
      expect((yield* read(2)).ownerCalls).toBeUndefined();
    }),
  );

  // final review minor 4: no cookie survives the record, and the verifier can still tell two of them apart
  suite.effect('records no cookie, only a digest by which two different ones are told apart', () =>
    Effect.gen(function* cookies() {
      const answered = {
        body: 'ok',
        bytes: new TextEncoder().encode('ok'),
        chunks: [],
        endAtMs: 1,
        firstByteAtMs: 1,
        headers: [],
        status: 200,
        statusText: 'OK',
      };
      const recorded = (headers: Readonly<Record<string, string>>) =>
        recordRaw({ headers, host: 'shop-cs.localhost:1', path: '/', port: 1 }, answered, {
          caller: 'the harness',
          note: 'a recorded read',
          origin: 'DEPLOYMENT',
          scenario: 'E1-13.guest',
          secrets: [],
        });
      const first = yield* recorded({ cookie: 'market=cz' });
      const second = yield* recorded({ Cookie: 'market=sk' });
      expect(first.request.headers).toEqual([['cookie', '[redacted]']]);
      expect(JSON.stringify([first, second])).not.toContain('market=');
      expect(first.request.cookieSha256).toHaveLength(64);
      expect(second.request.cookieSha256).not.toBe(first.request.cookieSha256);
      expect((yield* recorded({})).request.cookieSha256).toBeUndefined();
    }),
  );

  // #1980: a real recorded exchange, written by the recorder to its file, holds no Guest session in a header or a body
  suite.effect('withholds the ontos-guest-session header and every Guest reference from a recorded exchange file', () =>
    Effect.gen(function* guestSession() {
      const directory = temporaryDirectory();
      const reference = 'ccc:guest-session:0b9f1c2e-5d4a-4e8b-9a37-1f2e3d4c5b6a';
      const body = JSON.stringify({ guestSessionRef: reference });
      const recorder = yield* openRecorder(directory, [], new Map([[1, 'own-client']]), () => []);
      const artifact = yield* recorder.recordRaw(
        'E1-13.guest',
        { headers: { 'Ontos-Guest-Session': reference }, host: 'shop-cs.localhost:1', path: '/cart', port: 1 },
        {
          body,
          bytes: new TextEncoder().encode(body),
          chunks: [],
          endAtMs: 1,
          firstByteAtMs: 1,
          headers: [['ontos-guest-session', reference]],
          status: 200,
          statusText: 'OK',
        },
        { caller: 'the harness', note: 'a Guest read' },
      );
      const text = yield* (yield* FileSystem.FileSystem).readFileString(join(directory, artifact.file));
      const exchange = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ExchangeSchema))(text);
      expect(text).not.toContain('0b9f1c2e');
      expect(exchange.request.headers).toEqual([['Ontos-Guest-Session', '[redacted]']]);
      expect(exchange.response.headers).toEqual([['ontos-guest-session', '[redacted]']]);
      expect(exchange.response.bodyExcerpt).toBe('{"guestSessionRef":"[guest-reference]"}');
    }),
  );

  suite.effect('attributes a resource request only to the client its token names', () =>
    Effect.sync(() => {
      expect(madeBy('principal-2', calledWith(bearerOf('principal-2')))).toBe(true);
      expect(madeBy('principal-2', calledWith(bearerOf('someone-else')))).toBe(false);
      expect(madeBy('principal-2', calledWith('Bearer not-a-token'))).toBe(false);
      expect(madeBy('principal-2', calledWith())).toBe(false);
    }),
  );

  // A browser trace names the directory it was recorded into, which is the temporary one of the machine
  suite.effect('no retained file names the temporary directory of the machine, in either of its spellings', () =>
    Effect.gen(function* temporary() {
      const replacements = yield* machinePaths;
      const trace = '{"tracesDir":"/var/folders/ab/T/x/output"} /private/var/folders/ab/T/y';
      expect(withoutMachinePaths(trace, replacements)).toBe('{"tracesDir":"<tmp>/x/output"} <tmp>/y');
    }).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env: { HOME: '/Users/someone', TMPDIR: '/var/folders/ab/T/' } }),
      ),
    ),
  );

  suite.effect('a homepage cannot stand in for another resource or expose a routing snapshot', () =>
    Effect.sync(() => {
      const shared = {
        context: {
          channel: 'B2C',
          choices: [],
          market: {
            marketId: identity.marketId,
            selectionSource: 'EXPLICIT',
            sellingLegalEntityId: identity.sellingLegalEntityId,
          },
          status: 'RESOLVED',
        },
        hostRevision: 1,
        indexable: false,
      };
      const address = {
        _tag: 'FOUND',
        alternates: { entries: [], revision: 1, status: 'COMPLETE' },
        canonicalUrl: 'https://shop.example.test/cs',
        disposition: 'CANONICAL',
        host: 'shop.example.test',
        language: 'cs',
        path: '/cs',
        revision: 1,
      };
      const homepage = { ...shared, ...address, entries: [] };
      const body = JSON.stringify(homepage);
      const reference = {
        moduleId: 'commerce.catalog',
        resourceId: identity.marketId,
        resourceType: 'commerce.catalog.product',
        tenantId: identity.tenantId,
      };
      const content = {
        blocks: [
          { blockId: 'intro', spans: [{ text: 'hello', type: 'text' }], subjects: [reference], type: 'paragraph' },
        ],
        changePosition: 1,
        contentId: identity.marketId,
        dependencies: { assetRefs: [], blockVariantIds: [], hostKeys: [], linkedTargets: [] },
        kind: 'PAGE',
        language: 'cs',
        revisionId: identity.marketId,
        title: 'Intro',
        useKey: 'about-us',
        variantId: identity.marketId,
      };
      const withText = (title: string) =>
        JSON.stringify({
          ...homepage,
          entries: [{ content: { ...content, title }, contentScope: 'TENANT' }],
        });
      const qualified = withText('Intro');
      expect(declaredContentIds(identity.tenantId, 'contents', qualified)).toEqual([identity.tenantId]);
      expect(declaredContentIds(identity.tenantId, 'contents', withText(identity.tenantId))).toEqual([]);
      expect(declaredContentIds(identity.applicationUuid, 'contents', qualified)).toEqual([]);
      expect(declaredContentIds(identity.tenantId, 'contents/%2Fcs%2Farticle', qualified)).toEqual([]);
      expect(
        declaredContentIds(identity.tenantId, 'contents', JSON.stringify({ ...homepage, tenantId: identity.tenantId })),
      ).toEqual([]);
      const decoded = resourceAnswer('contents', body);
      expect(decoded).toEqual({ ...shared, page: { ...address, target: { kind: 'HOMEPAGE' }, texts: [] } });
      expect(resourceAnswer('contents', JSON.stringify(decoded))).toBeNull();
      expect(resourceAnswer('contents', JSON.stringify({ ...homepage, target: { kind: 'HOMEPAGE' } }))).toBeNull();
      const article = JSON.stringify({
        ...shared,
        ...address,
        content,
        contentScope: 'TENANT',
        productId: identity.marketId,
      });
      expect(resourceAnswer('contents/%2Fcs%2Farticle', article)).toEqual({
        ...shared,
        page: {
          ...address,
          content,
          target: {
            contentId: content.contentId,
            contentScope: 'TENANT',
            kind: 'CONTENT',
            productId: identity.marketId,
            useKey: content.useKey,
          },
        },
      });
      expect(resourceAnswer('contents', article)).toBeNull();
      expect(resourceAnswer('contents/%2Fcs%2Farticle', body)).toBeNull();
      expect(resourceAnswer('products/%2Fcs%2Fproduct', body)).toBeNull();
      expect(resourceAnswer('contents', JSON.stringify({ ...homepage, binding: { hosts: [] } }))).toBeNull();
    }),
  );

  suite.effect('unresolved and redirected reads use flat HTTP results for each resource', () =>
    Effect.sync(() => {
      const shared = {
        context: { channel: 'B2C', choices: [], status: 'SELECTION_REQUIRED' },
        hostRevision: 1,
        indexable: false,
      };
      const redirect = {
        _tag: 'REDIRECT',
        canonicalUrl: 'https://shop.example.test/cs',
        disposition: 'PERMANENT',
        host: 'shop.example.test',
        language: 'cs',
        path: '/cs',
        revision: 1,
      };
      for (const endpoint of ['contents', 'contents/%2Fcs%2Farticle', 'products/%2Fcs%2Fproduct']) {
        for (const page of [{ _tag: 'UNKNOWN' }, { _tag: 'GONE' }, redirect]) {
          expect(resourceAnswer(endpoint, JSON.stringify({ ...shared, ...page }))).toEqual({ ...shared, page });
          expect(resourceAnswer(endpoint, JSON.stringify({ ...shared, page }))).toBeNull();
        }
      }
    }),
  );

  suite.effect('one public path is carried by the resource key or by the scoped content collection', () =>
    Effect.sync(() => {
      const base = '/commerce-storefront-api-api/storefront/v1';
      const host = 'host=shop.example.test';
      const publicPath = '/cs/produkt/čaj';
      for (const resource of ['products', 'contents']) {
        const read = `${base}/${resource}/${encodeURIComponent(publicPath)}?${host}`;
        expect(localizedRead(read)?.address).toBe(publicPath);
        expect(localizedRead(`${read}&path=/cs`)).toBeNull();
        expect(localizedRead(`${base}/${resource}/%2Fcs%ZZ?${host}`)).toBeNull();
      }
      const collection = `${base}/contents?${host}&path=%2Fcs&uses=TENANT%3Aabout-us`;
      expect(localizedRead(collection)?.address).toBe('/cs');
      expect(localizedRead(`${collection}&resource=homepage`)).toBeNull();
    }),
  );
});
