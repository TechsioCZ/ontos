import { createHash } from 'node:crypto';

import { Clock, DateTime, Duration, Effect, Option, Schema } from 'effect';

import { httpStatusField } from './http.mts';
import type { Exchange } from './http.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofVerdict } from './report.mts';

/*
 * No search words in DEV's logs (#1709 H6-F01, H-QUERY-RETENTION A). The run asks every Search route one sentinel
 * question: a word made of the run's random token that no record carries, so it can only reach a log as the text of a
 * question. Then it reads DEV's log sinks and looks for that word in every form a question could be kept in: the text
 * itself, its prefix down to the run's marker, and its SHA-256, SHA-1 and base64 forms. Any line holding one FAILs that
 * sink; the line itself is never printed (logs can carry personal data), only how many lines and which forms.
 *
 * A sink only PASSes when its read covers the sentinel questions: it reaches back past the first one (the read was not
 * cut at its line limit, or its oldest line is older) and forward past the last one (a line logged after it, or the
 * delivery settle time has passed since its answer). Otherwise it is BLOCKED with the reason. Each route is also asked
 * two questions it must refuse with HTTP 400 (201 characters; an invalid language tag, or on staff search an unknown
 * field), so a refused question must leave no trace either. A refused question answered 200 FAILs its route; any other
 * answer that is not the expected status proves nothing about the route and is BLOCKED. The log read is injected: the
 * run reads DEV's logs through zcli (`dev-logs.mts`), the unit test through fixtures. Nothing is created, so nothing
 * is cleaned up.
 */

const PHASE = 'query-retention';
const POLL_INTERVAL = Duration.seconds(5);
/** How long a sink may take to deliver a logged line; a read this long after the last answer covers it. */
export const LOG_SETTLE = Duration.seconds(30);
/** How far DEV's log clock may differ from this machine's. */
export const CLOCK_TOLERANCE = Duration.seconds(5);
/** The sentinels' shared prefix: `stopa` and the run token, letters only so every analyzer keeps it whole. */
export const sentinelMarker = (token: string) => `stopa${token}`;

/** Every Search route a question can reach: OntOS staff search, the three storefront routes and the Guest preview. */
export const SentinelRouteSchema = Schema.Literals([
  'staff.full',
  'staff.suggestions',
  'storefront.listing',
  'storefront.full',
  'storefront.suggestions',
  'storefront.preview',
]);
export type SentinelRoute = typeof SentinelRouteSchema.Type;
export const SENTINEL_ROUTES = SentinelRouteSchema.literals;

const ROUTE_SUFFIX = {
  'staff.full': 'pa',
  'staff.suggestions': 'pb',
  'storefront.full': 'gb',
  'storefront.listing': 'ga',
  'storefront.preview': 'gd',
  'storefront.suggestions': 'gc',
} as const satisfies Readonly<Record<SentinelRoute, string>>;

/** The question of one route: the marker and the route's own two letters, so a leak names its route. */
export const sentinelQuestion = (token: string, route: SentinelRoute) =>
  `${sentinelMarker(token)}${ROUTE_SUFFIX[route]}`;

/** Asks one route a question, as the Shell's browser or the storefront would. */
export type SentinelAsk<R> = (question: string, invalidLanguage: boolean) => Effect.Effect<Exchange, never, R>;

/** The log sinks of DEV: each service's application log, and the access (webserver) log of the HTTP services. */
export const LogSourceSchema = Schema.Struct({
  messageType: Schema.Literals(['APPLICATION', 'WEBSERVER']),
  service: Schema.Literals(['app', 'storefront', 'db18']),
});
export type LogSource = typeof LogSourceSchema.Type;
export const LOG_SOURCES: readonly LogSource[] = [
  { messageType: 'APPLICATION', service: 'app' },
  { messageType: 'WEBSERVER', service: 'app' },
  { messageType: 'APPLICATION', service: 'storefront' },
  { messageType: 'WEBSERVER', service: 'storefront' },
  { messageType: 'APPLICATION', service: 'db18' },
];
export const sourceLabel = (source: LogSource) => `${source.service}/${source.messageType.toLowerCase()}`;

/** One read of a sink: its raw lines (newest last) and the line limit it was cut at. */
export const LogLinesSchema = Schema.TaggedStruct('LogLines', {
  limit: Schema.Int,
  lines: Schema.Array(Schema.String),
});
/** A sink that could not be read, and why. */
export const LogUnreadableSchema = Schema.TaggedStruct('LogUnreadable', { reason: Schema.String });
export const LogReadingSchema = Schema.Union([LogLinesSchema, LogUnreadableSchema]);
export type LogReading = typeof LogReadingSchema.Type;
export type LogRead = (source: LogSource) => Effect.Effect<LogReading>;
const isUnreadable = Schema.is(LogUnreadableSchema);

/** A line `<timestamp>\t<message>`: its instant, when the timestamp parses. */
export const lineInstant = (line: string): Option.Option<number> => {
  const tab = line.indexOf('\t');
  return tab <= 0 ? Option.none() : DateTime.make(line.slice(0, tab)).pipe(Option.map(DateTime.toEpochMillis));
};

/** One sentinel as sent: the question and what Search answered. */
export interface SentSentinel {
  readonly answered: boolean;
  readonly question: string;
  readonly route: SentinelRoute;
}

/** When the sentinel questions were asked, on this machine's clock. */
export interface SentinelWindow {
  readonly firstSentAt: number;
  readonly lastAnsweredAt: number;
  readonly lastSentAt: number;
}

/** A form a question could be kept in, lower case, and which form it is. */
interface Form {
  readonly form: 'text' | 'marker' | 'sha256' | 'sha1' | 'base64';
  readonly route: SentinelRoute | 'any';
  readonly value: string;
}

const digest = (algorithm: 'sha1' | 'sha256', text: string) => createHash(algorithm).update(text).digest('hex');

/** Every form of every sentinel that may never appear in a log. */
export const sentinelForms = (token: string, sentinels: readonly SentSentinel[]): readonly Form[] => [
  { form: 'marker', route: 'any', value: sentinelMarker(token) },
  ...sentinels.flatMap(({ question, route }): Form[] => [
    { form: 'text', route, value: question },
    { form: 'sha256', route, value: digest('sha256', question) },
    { form: 'sha1', route, value: digest('sha1', question) },
    // Base64url without padding; a line's standard alphabet is mapped onto it. Searched case-insensitively, which
    // only widens the net.
    { form: 'base64', route, value: Buffer.from(question, 'utf-8').toString('base64url').toLowerCase() },
  ]),
];

/** The forms one line holds: compared in lower case, base64 also in the url-safe alphabet. */
const formsIn = (line: string, forms: readonly Form[]): readonly Form[] => {
  const lower = line.toLowerCase();
  const urlSafe = lower.replaceAll('+', '-').replaceAll('/', '_');
  return forms.filter(({ form, value }) => {
    const haystack = form === 'base64' ? urlSafe : lower;
    return haystack.includes(value);
  });
};

/** The verdict on one read of one sink; `final` once waiting longer cannot change it. */
export interface SinkJudgement {
  /** What the sink needed to show; reported on every verdict other than PASS. */
  readonly expected: string;
  readonly fields: ProofFields;
  readonly final: boolean;
  readonly verdict: ProofVerdict;
}

export interface JudgeInput {
  readonly forms: readonly Form[];
  /** Whether at least one sentinel was answered with HTTP 200 and so reached Search. */
  readonly reachedSearch: boolean;
  /** When this read started, on this machine's clock. */
  readonly readAt: number;
  readonly reading: LogReading;
  readonly window: SentinelWindow;
}

const NO_SENTINEL = 'no line holding a sentinel question, its prefix, hash or base64 form';

/** Judges one read of one sink against the sentinels. */
export const judgeLogReading = (input: JudgeInput): SinkJudgement => {
  const { reading, window } = input;
  if (isUnreadable(reading)) {
    return {
      expected: 'a readable log of the sink',
      fields: { problem: reading.reason },
      final: false,
      verdict: 'BLOCKED',
    };
  }
  if (reading.lines.length === 0) {
    return {
      expected: 'at least one line of the sink: an empty read covers nothing',
      fields: { lines: 0 },
      final: true,
      verdict: 'BLOCKED',
    };
  }
  const { limit, lines } = reading;
  const leaked = new Set<string>();
  const routes = new Set<string>();
  let leakedLines = 0;
  for (const line of lines) {
    const found = formsIn(line, input.forms);
    leakedLines += found.length > 0 ? 1 : 0;
    for (const { form, route } of found) {
      leaked.add(form);
      if (route !== 'any') {
        routes.add(route);
      }
    }
  }
  const instants = lines.flatMap((line) => Option.toArray(lineInstant(line)));
  const tolerance = Duration.toMillis(CLOCK_TOLERANCE);
  const complete = lines.length < limit;
  const reachesBack = complete || instants.some((instant) => instant <= window.firstSentAt - tolerance);
  const loggedAfter = instants.some((instant) => instant >= window.lastSentAt - tolerance);
  const settled = input.readAt - window.lastAnsweredAt >= Duration.toMillis(LOG_SETTLE);
  let coveredBy = 'none';
  if (loggedAfter) {
    coveredBy = 'line';
  } else if (settled) {
    coveredBy = 'settle';
  }
  const fields: ProofFields = {
    complete,
    coveredBy,
    forms: [...leaked].toSorted().join(',') || 'none',
    leakedLines,
    lines: lines.length,
    routes: [...routes].toSorted().join(',') || 'none',
  };
  if (leakedLines > 0) {
    return { expected: NO_SENTINEL, fields, final: true, verdict: 'FAIL' };
  }
  if (!reachesBack) {
    return {
      expected: `a read reaching back past the first sentinel; the ${String(limit)} newest lines all came later`,
      fields,
      final: true,
      verdict: 'BLOCKED',
    };
  }
  if (!loggedAfter && !settled) {
    return { expected: 'a line logged after the last sentinel', fields, final: false, verdict: 'BLOCKED' };
  }
  if (!input.reachedSearch) {
    return {
      expected: 'a sentinel question Search answered with HTTP 200',
      fields,
      final: true,
      verdict: 'BLOCKED',
    };
  }
  return { expected: NO_SENTINEL, fields, final: true, verdict: 'PASS' };
};

/** Asks each route accepted and refused questions, recording whether Search answered it. */
export const askSentinels = <R,>(token: string, asks: Readonly<Record<SentinelRoute, Option.Option<SentinelAsk<R>>>>) =>
  Effect.gen(function* ask() {
    const sent: SentSentinel[] = [];
    let firstSentAt: number | undefined;
    let lastSentAt = 0;
    let lastAnsweredAt = 0;
    for (const route of SENTINEL_ROUTES) {
      const routeAsk = asks[route];
      const question = sentinelQuestion(token, route);
      for (const probe of [
        { invalid: false, status: 200, step: `${route} sentinel question reaches Search`, text: question },
        { invalid: false, status: 400, step: `${route} refuses 201 characters`, text: `${question}x`.padEnd(201, 'x') },
        { invalid: true, status: 400, step: `${route} refuses invalid language`, text: `${question}lang` },
      ]) {
        if (Option.isNone(routeAsk)) {
          yield* record(check(PHASE, probe.step, 'BLOCKED', { expected: 'a signed-in reader of this route' }));
          continue;
        }
        lastSentAt = yield* Clock.currentTimeMillis;
        firstSentAt ??= lastSentAt;
        const answer = yield* routeAsk.value(probe.text, probe.invalid);
        lastAnsweredAt = yield* Clock.currentTimeMillis;
        sent.push({ answered: probe.status === 200 && answer.status === 200, question: probe.text, route });
        let verdict: ProofVerdict = 'BLOCKED';
        if (answer.status === probe.status) {
          verdict = 'PASS';
        } else if (probe.status === 400 && answer.status === 200) {
          verdict = 'FAIL';
        }
        yield* record(
          check(PHASE, probe.step, verdict, {
            expected:
              probe.status === 200
                ? 'HTTP 200: only an answered question proves its route keeps no search words'
                : 'HTTP 400: the route refuses the question, never answers it',
            ...httpStatusField(answer.status),
          }),
        );
      }
    }
    return firstSentAt === undefined
      ? Option.none<{ readonly sent: readonly SentSentinel[]; readonly window: SentinelWindow }>()
      : Option.some({ sent, window: { firstSentAt, lastAnsweredAt, lastSentAt } });
  });

/**
 * Reads every sink until its read covers the sentinels or the settle time has passed, and records one verdict per
 * sink. A sink holding a sentinel FAILs at once.
 */
export const inspectLogs = (
  read: LogRead,
  sources: readonly LogSource[],
  forms: readonly Form[],
  sent: readonly SentSentinel[],
  window: SentinelWindow,
) =>
  Effect.gen(function* inspect() {
    const reachedSearch = sent.some(({ answered }) => answered);
    let pending = [...sources];
    for (;;) {
      const readAt = yield* Clock.currentTimeMillis;
      const settled = readAt - window.lastAnsweredAt >= Duration.toMillis(LOG_SETTLE);
      const waiting: LogSource[] = [];
      for (const source of pending) {
        const judgement = judgeLogReading({ forms, reachedSearch, readAt, reading: yield* read(source), window });
        if (judgement.final || settled) {
          const { expected, fields, verdict } = judgement;
          yield* record(
            check(PHASE, `${sourceLabel(source)} log holds no sentinel question`, verdict, { expected, fields }),
          );
        } else {
          waiting.push(source);
        }
      }
      pending = waiting;
      if (pending.length === 0) {
        return;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

export interface QueryRetentionInput<R> {
  readonly asks: Readonly<Record<SentinelRoute, Option.Option<SentinelAsk<R>>>>;
  readonly read: Option.Option<LogRead>;
  readonly sources: readonly LogSource[];
  readonly token: string;
}

/** Asks every route its sentinel question, then judges every log sink of DEV. */
export const runQueryRetentionProof = <R,>(input: QueryRetentionInput<R>) =>
  Effect.gen(function* queryRetention() {
    const asked = yield* askSentinels(input.token, input.asks);
    if (Option.isNone(asked) || Option.isNone(input.read)) {
      yield* record(
        check(PHASE, 'DEV logs hold no search words', 'BLOCKED', {
          expected: Option.isNone(asked) ? 'a route to ask a sentinel question' : 'a reader of the DEV logs (zcli)',
        }),
      );
      return;
    }
    const { sent, window } = asked.value;
    yield* inspectLogs(input.read.value, input.sources, sentinelForms(input.token, sent), sent, window);
  });
