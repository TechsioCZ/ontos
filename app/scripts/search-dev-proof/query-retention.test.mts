import { createHash } from 'node:crypto';

import { Duration, Effect, Fiber, FileSystem, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { ZCLI_LOG_LIMIT, argumentLogTarget, loadLogTarget, zcliLogArguments } from './dev-logs.mts';
import type { Exchange } from './http.mts';
import {
  LOG_SETTLE,
  LOG_SOURCES,
  SENTINEL_ROUTES,
  judgeLogReading,
  runQueryRetentionProof,
  sentinelForms,
  sentinelMarker,
  sentinelQuestion,
  sourceLabel,
} from './query-retention.mts';
import type { LogReading, LogSource, SentinelAsk, SentinelRoute, SentSentinel } from './query-retention.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

const [staffFull, staffSuggestions, storefrontListing, storefrontFull, storefrontSuggestions, storefrontPreview] =
  SENTINEL_ROUTES;
const token = 'zkabhcdeijk';
const start = Date.UTC(2026, 11, 18, 10);
const window = { firstSentAt: start, lastAnsweredAt: start + 900, lastSentAt: start + 800 };
const at = (offsetMs: number, message: string) => `${new Date(start + offsetMs).toISOString()}\t${message}`;
const sent: readonly SentSentinel[] = SENTINEL_ROUTES.map((route) => ({
  answered: true,
  question: sentinelQuestion(token, route),
  route,
}));
const forms = sentinelForms(token, sent);
const fullQuestion = sentinelQuestion(token, storefrontFull);
/** What a safe sink logs around a search: correlation, outcome and milliseconds, never the question. */
const safeLines = [
  at(-60_000, 'Customer Context guest discovery timing correlationId=6f1c… outcome=results totalMillis=41'),
  at(1000, 'Commerce Search guest timing correlationId=0b2e… operation=full totalMillis=37'),
];
const lines = (logged: readonly string[], limit = ZCLI_LOG_LIMIT): LogReading => ({
  _tag: 'LogLines',
  limit,
  lines: logged,
});
const zcliFailed: LogReading = { _tag: 'LogUnreadable', reason: 'zcli exit 1' };
const judge = (reading: LogReading, readAt = start + 2000, reachedSearch = true) =>
  judgeLogReading({ forms, reachedSearch, readAt, reading, window });

it('gives every route its own letters-only question under the run marker', () => {
  const questions = SENTINEL_ROUTES.map((route) => sentinelQuestion(token, route));
  expect(new Set(questions).size).toBe(SENTINEL_ROUTES.length);
  for (const question of questions) {
    expect(question).toMatch(/^[a-z]+$/u);
    expect(question.startsWith(sentinelMarker(token))).toBe(true);
  }
});

it('passes a sink whose complete read reaches past the sentinels and holds none of them', () => {
  expect(judge(lines(safeLines))).toMatchObject({
    fields: { complete: true, coveredBy: 'line', forms: 'none', leakedLines: 0, lines: 2, routes: 'none' },
    final: true,
    verdict: 'PASS',
  });
});

it('fails on the question, a cut prefix, a hash or a base64 form, without printing the line', () => {
  const sha256 = createHash('sha256').update(fullQuestion).digest('hex').toUpperCase();
  const base64 = Buffer.from(fullQuestion, 'utf-8').toString('base64');
  const leaks: readonly [string, string, string][] = [
    [`POST /storefront/v1/searches?query=${fullQuestion} 200 jana@example.invalid`, 'marker,text', storefrontFull],
    [`slow query q="${sentinelMarker(token)}g" took 900 ms`, 'marker', 'none'],
    [`search memo key ${sha256}`, 'sha256', storefrontFull],
    [`trace attribute body=${base64}`, 'base64', storefrontFull],
  ];
  for (const [line, found, routes] of leaks) {
    const judgement = judge(lines([...safeLines, at(1200, line)]));
    expect(judgement).toMatchObject({
      fields: { forms: found, leakedLines: 1, routes },
      final: true,
      verdict: 'FAIL',
    });
    expect(JSON.stringify(judgement)).not.toContain('jana@example.invalid');
  }
  // A leak fails even when no sentinel was answered and the read is cut short.
  const cut = Array.from({ length: 3 }, (_, index) => at(500 + index, `line ${String(index)} ${fullQuestion}`));
  expect(judge(lines(cut, 3), start + 2000, false)).toMatchObject({ fields: { leakedLines: 3 }, verdict: 'FAIL' });
});

it('blocks a read cut at its limit that starts after the first sentinel, and an unanswered run', () => {
  const busy = [at(100, 'a'), at(200, 'b'), at(1000, 'c')];
  expect(judge(lines(busy, 3))).toMatchObject({ fields: { complete: false }, final: true, verdict: 'BLOCKED' });
  expect(judge(lines([at(-10_000, 'old'), ...busy.slice(1)], 3))).toMatchObject({ verdict: 'PASS' });
  expect(judge(lines(safeLines), start + 2000, false)).toMatchObject({
    expected: 'a sentinel question Search answered with HTTP 200',
    final: true,
    verdict: 'BLOCKED',
  });
});

it('blocks an empty sink even a minute after Search answered', () => {
  expect(judge({ _tag: 'LogLines', limit: 1000, lines: [] }, window.lastAnsweredAt + 60_000, true)).toMatchObject({
    fields: { lines: 0 },
    final: true,
    verdict: 'BLOCKED',
  });
});

it('waits for a line after the sentinels or the settle time, and keeps an unreadable sink open', () => {
  const quiet = lines([at(-60_000, 'database system is ready to accept connections')]);
  expect(judge(quiet)).toMatchObject({ fields: { coveredBy: 'none' }, final: false, verdict: 'BLOCKED' });
  const settledAt = window.lastAnsweredAt + Duration.toMillis(LOG_SETTLE);
  expect(judge(quiet, settledAt)).toMatchObject({ fields: { coveredBy: 'settle' }, final: true, verdict: 'PASS' });
  expect(judge(zcliFailed)).toEqual({
    expected: 'a readable log of the sink',
    fields: { problem: 'zcli exit 1' },
    final: false,
    verdict: 'BLOCKED',
  });
});

const answered = (status: number | null): Exchange => ({ body: '{}', elapsedMs: 5, status });
const reaches = (route: SentinelRoute) => `${route} sentinel question reaches Search`;
const holdsNone = (label: string) => `${label} log holds no sentinel question`;
const storefrontApplication = 'storefront/application';

it.effect('asks accepted and refused questions, then judges every sink until each read covers the sentinels', () =>
  Effect.gen(function* run() {
    yield* TestClock.setTime(start);
    const questions: [SentinelRoute, string][] = [];
    const ask =
      (route: SentinelRoute, status: number | null): SentinelAsk<never> =>
      (question, invalid) =>
        Effect.sync(() => {
          questions.push([route, question]);
          return answered(invalid || question.length === 201 ? 400 : status);
        });
    const reads: string[] = [];
    let appReads = 0;
    const logRead = (source: LogSource) =>
      Effect.sync((): LogReading => {
        const label = sourceLabel(source);
        reads.push(label);
        if (label === 'app/application') {
          appReads += 1;
          return appReads === 1 ? zcliFailed : lines([...safeLines, at(5000, 'Shell search timing outcome=results')]);
        }
        if (label === storefrontApplication) {
          return lines([...safeLines, at(1500, `guest search failed for query ${fullQuestion}`)]);
        }
        return lines(label === 'db18/application' ? [at(-60_000, 'checkpoint complete')] : safeLines);
      });
    const fiber = yield* runQueryRetentionProof({
      asks: {
        [staffFull]: Option.some(ask(staffFull, 200)),
        [staffSuggestions]: Option.some(ask(staffSuggestions, 200)),
        [storefrontFull]: Option.some(ask(storefrontFull, 200)),
        [storefrontListing]: Option.some(ask(storefrontListing, 503)),
        [storefrontPreview]: Option.none(),
        [storefrontSuggestions]: Option.none(),
      },
      read: Option.some(logRead),
      sources: LOG_SOURCES,
      token,
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust(LOG_SETTLE);
    yield* Fiber.join(fiber);
    const available: SentinelRoute[] = [staffFull, staffSuggestions, storefrontListing, storefrontFull];
    expect(questions).toEqual(
      available.flatMap((route) => {
        const q = sentinelQuestion(token, route);
        return [
          [route, q],
          [route, q.padEnd(201, 'x')],
          [route, `${q}lang`],
        ];
      }),
    );
    const checks = yield* (yield* ProofRecorder).checks;
    expect(JSON.stringify(checks)).not.toContain(token);
    expect(checks.map(({ step, verdict }) => `${verdict} ${step}`)).toEqual([
      ...SENTINEL_ROUTES.flatMap((route) => {
        const result = available.includes(route) && route !== storefrontListing ? 'PASS' : 'BLOCKED';
        return [
          `${result} ${reaches(route)}`,
          `${available.includes(route) ? 'PASS' : 'BLOCKED'} ${route} refuses 201 characters`,
          `${available.includes(route) ? 'PASS' : 'BLOCKED'} ${route} refuses invalid language`,
        ];
      }),
      `PASS ${holdsNone('app/webserver')}`,
      `FAIL ${holdsNone(storefrontApplication)}`,
      `PASS ${holdsNone('storefront/webserver')}`,
      `PASS ${holdsNone('app/application')}`,
      `PASS ${holdsNone('db18/application')}`,
    ]);
    expect(checks.every(({ phase }) => phase === 'query-retention')).toBe(true);
    expect(checks[6]).toMatchObject({ httpStatus: 503 });
    expect(checks.at(-1)).toMatchObject({ fields: { coveredBy: 'settle' } });
    // The first round reads every sink; the unreadable and the quiet one are read again until they settle.
    expect(reads.slice(0, LOG_SOURCES.length)).toEqual(LOG_SOURCES.map(sourceLabel));
    expect(reads.filter((label) => label === storefrontApplication)).toHaveLength(1);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('blocks the log check without a reader or any route to ask', () =>
  Effect.gen(function* blocked() {
    const none = Option.none<SentinelAsk<never>>();
    yield* runQueryRetentionProof({
      asks: {
        [staffFull]: none,
        [staffSuggestions]: none,
        [storefrontFull]: none,
        [storefrontListing]: none,
        [storefrontPreview]: none,
        [storefrontSuggestions]: none,
      },
      read: Option.none(),
      sources: LOG_SOURCES,
      token,
    });
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.at(-1)).toMatchObject({
      expected: 'a route to ask a sentinel question',
      step: 'DEV logs hold no search words',
      verdict: 'BLOCKED',
    });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const demoProjectId = 'stable-project';
const devConfig = (projectId: string) =>
  JSON.stringify({
    demoProjectId,
    origins: { shell: 'https://shell.invalid/', storefront: 'https://storefront.invalid/' },
    projectId,
    schemaVersion: 1,
    services: { app: 'app-service', db18: 'db-service', spicedb: 'spicedb-service', storefront: 'storefront-service' },
    variables: {},
  });
const files = (text: string) =>
  FileSystem.makeNoop({ exists: () => Effect.succeed(true), readFileString: () => Effect.succeed(text) });

it.effect('names the DEV log target from arguments and refuses STABLE or a blank id', () =>
  Effect.sync(() => {
    const input = {
      demoProjectId,
      projectId: 'dev',
      services: { app: 'a', db18: 'd', storefront: 's' },
    };
    const target = argumentLogTarget(input);
    expect(Option.isSome(target)).toBe(true);
    if (Option.isSome(target)) {
      expect(zcliLogArguments(target.value, { messageType: 'APPLICATION', service: 'app' })).toEqual(
        expect.arrayContaining(['--project-id', 'dev', '--service-id', 'a']),
      );
    }
    expect(Option.isNone(argumentLogTarget({ ...input, projectId: input.demoProjectId }))).toBe(true);
    expect(Option.isNone(argumentLogTarget({ ...input, services: { ...input.services, storefront: '' } }))).toBe(true);
  }),
);

it.effect('reads the DEV project and services for zcli and refuses STABLE', () =>
  Effect.gen(function* target() {
    const loaded = yield* loadLogTarget('/dev-config.json', '/zcli').pipe(
      Effect.provideService(FileSystem.FileSystem, files(devConfig('dev'))),
    );
    expect(Option.isSome(loaded)).toBe(true);
    if (Option.isSome(loaded)) {
      expect(zcliLogArguments(loaded.value, { messageType: 'WEBSERVER', service: 'storefront' })).toEqual([
        'service',
        'log',
        '--project-id',
        'dev',
        '--service-id',
        'storefront-service',
        '--message-type',
        'WEBSERVER',
        '--limit',
        '1000',
        '--format',
        'FULL',
        '--format-template',
        '{{.Timestamp}}\t{{.Message}}',
      ]);
    }
    const stable = yield* loadLogTarget('/dev-config.json', '/zcli').pipe(
      Effect.provideService(FileSystem.FileSystem, files(devConfig('stable-project'))),
    );
    expect(Option.isNone(stable)).toBe(true);
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.map(({ verdict }) => verdict)).toEqual(['PASS', 'FAIL']);
    expect(checks[1]).toMatchObject({ expected: 'the DEV project, never STABLE' });
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

const lostOrRefused = (text: string, invalid: boolean) => {
  if (invalid) {
    return null;
  }
  return text.length === 201 ? 400 : 200;
};

it.effect('catches refused questions by hash in every sink and blocks a lost refusal or an empty sink', () =>
  Effect.gen(function* refused() {
    yield* TestClock.setTime(start);
    const q = sentinelQuestion(token, staffFull);
    // The long question is refused; the invalid language gets no answer at all, which proves nothing.
    const ask = Option.some<SentinelAsk<never>>((text, invalid) =>
      Effect.succeed(answered(lostOrRefused(text, invalid))),
    );
    const none = Option.none<SentinelAsk<never>>();
    const asks = {
      [staffFull]: ask,
      [staffSuggestions]: none,
      [storefrontFull]: none,
      [storefrontListing]: none,
      [storefrontPreview]: none,
      [storefrontSuggestions]: none,
    };
    const hashes = [q.padEnd(201, 'x'), `${q}lang`].map((text) => createHash('sha256').update(text).digest('hex'));
    const readings = [...hashes.map((hash) => lines([...safeLines, at(1200, hash)])), lines([]), lines(safeLines)];
    for (const reading of readings) {
      yield* runQueryRetentionProof({
        asks,
        read: Option.some(() => Effect.succeed(reading)),
        sources: LOG_SOURCES,
        token,
      });
    }
    const checks = yield* (yield* ProofRecorder).checks;
    for (const source of LOG_SOURCES) {
      expect(
        checks.filter(({ step }) => step === holdsNone(sourceLabel(source))).map(({ verdict }) => verdict),
      ).toEqual(['FAIL', 'FAIL', 'BLOCKED', 'PASS']);
    }
    expect(checks.find(({ step }) => step === `${staffFull} refuses 201 characters`)?.verdict).toBe('PASS');
    expect(checks.find(({ step }) => step === `${staffFull} refuses invalid language`)?.verdict).toBe('BLOCKED');
    expect(JSON.stringify(checks)).not.toContain(token);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);

it.effect('fails a route that answers a question it must refuse', () =>
  Effect.gen(function* accepted() {
    const none = Option.none<SentinelAsk<never>>();
    yield* runQueryRetentionProof({
      asks: {
        [staffFull]: Option.some(() => Effect.succeed(answered(200))),
        [staffSuggestions]: none,
        [storefrontFull]: none,
        [storefrontListing]: none,
        [storefrontPreview]: none,
        [storefrontSuggestions]: none,
      },
      read: Option.none(),
      sources: LOG_SOURCES,
      token,
    });
    const checks = yield* (yield* ProofRecorder).checks;
    expect(checks.slice(0, 3).map(({ verdict }) => verdict)).toEqual(['PASS', 'FAIL', 'FAIL']);
  }).pipe(Effect.provideServiceEffect(ProofRecorder, proofRecorder)),
);
