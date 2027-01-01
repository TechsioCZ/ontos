import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import path from 'node:path';

import { NodeHttpServer, NodeServices, NodeSocket, NodeSocketServer } from '@effect/platform-node';
import { getGlobalDispatcher, setGlobalDispatcher } from '@effect/platform-node/Undici';
import {
  Clock,
  Console,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
  Scope,
  Stream,
} from 'effect';
import { expect, it } from 'effect-rstest';
import { Cookies, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { NetAddress } from 'effect/net';
import type { Socket } from 'effect/socket';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { TestClock, TestConsole } from 'effect/testing';

import { hostApplication, PUBLIC_PORT_FINISH_BUDGET, PUBLIC_PORT_FORCE_CLOSE_AFTER } from '../zerops/app-host.mts';

import { makeHostRefusalLog } from '../zerops/host-refusal-log.mts';
import {
  containerBoot,
  DEPLOY_READINESS_LIMIT,
  DRAIN_FORWARDED_HEADER,
  DRAIN_REFUSED_HEADER,
  drainSupersededHost,
  makeSupersedeDrain,
  platformDrainPeers,
  publicationAllowed,
  renewWhileHolding,
  restartMayPublish,
  takeoverClosesAt,
} from '../zerops/supersede-drain.mts';
import type { DrainPeer, SupersedeDrain } from '../zerops/supersede-drain.mts';
import { routingUnitCalls } from '../zerops/unit-call-routing.mts';
import { SHELL_PORT } from '../zerops/hosted-units.mts';
import { PROCESS_PORT_STRIDE, balanceProcesses, processPort } from '../zerops/http-processes.mts';

/** The unit port whose first process listens on `port`: the host relays to that process (`processPort`). */
const unitServedOn = (port: number): number => port - PROCESS_PORT_STRIDE;
/** One process in each set, as on a host with one core. */
const oneProcessEach = () => ({
  owners: balanceProcesses(1),
  search: balanceProcesses(1),
  searchPorts: new Set<number>(),
  shell: balanceProcesses(1),
});

/**
 * Two real hosts on loopback, each the real `hostApplication` on its own socket with its own `crm` unit, so a
 * superseded host relays over real HTTP exactly as on the platform; the platform's DNS answer is the injected peer.
 */

const EchoSchema = Schema.Struct({
  bytes: Schema.Number,
  hop: Schema.Boolean,
  host: Schema.String,
  marker: Schema.Boolean,
  path: Schema.String,
  release: Schema.String,
});
const decodeEcho = Schema.decodeUnknownOption(Schema.fromJsonString(EchoSchema));
const ECHO = '/_m/crm/echo';
const UPLOAD = '/_m/crm/upload';

/** A unit that names its release: `/echo` and `/upload` answer JSON, `/events` streams until the client goes. */
const unitApplication = (release: string, seen: Ref.Ref<number>) =>
  Effect.gen(function* unit() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* Ref.update(seen, (count) => count + 1);
    const pathname = request.url.split('?')[0] ?? '';
    if (pathname === '/slow') {
      yield* Effect.sleep('1500 millis');
    }
    if (pathname === '/refused' && release === 'old') {
      // What a unit of a release Core refuses answers: the request never reached the owner's work.
      return HttpServerResponse.text('refused', { status: 503 });
    }
    if (pathname === '/events') {
      return HttpServerResponse.stream(
        Stream.tick('50 millis').pipe(Stream.map((): Uint8Array => new TextEncoder().encode(`data: ${release}\n\n`))),
        { contentType: 'text/event-stream' },
      );
    }
    if (pathname === '/signals') {
      // A unit that sets the host's own drain headers, by mistake or on purpose.
      return HttpServerResponse.text(release).pipe(
        HttpServerResponse.setHeader(DRAIN_REFUSED_HEADER, 'draining'),
        HttpServerResponse.setHeader(DRAIN_FORWARDED_HEADER, '1'),
      );
    }
    if (pathname.startsWith('/static/js/')) {
      // A content-hashed build file, sent without caching and with the unit's own timings; or, at a lookalike
      // address, a page.
      const page = pathname.includes('/page.');
      return HttpServerResponse.text(page ? '<!doctype html>' : 'export {};', {
        contentType: page ? 'text/html' : 'text/javascript',
      }).pipe(HttpServerResponse.setHeader('server-timing', 'owner-total;dur=1'));
    }
    const body = request.method === 'POST' ? yield* request.arrayBuffer.pipe(Effect.orDie) : new ArrayBuffer(0);
    return HttpServerResponse.text(
      JSON.stringify({
        bytes: body.byteLength,
        hop: request.headers['x-hop-secret'] !== undefined || request.headers['proxy-authorization'] !== undefined,
        host: request.headers['host'] ?? '',
        marker: request.headers[DRAIN_FORWARDED_HEADER] !== undefined,
        path: request.url,
        release,
      }),
      { contentType: 'application/json' },
    );
  });

/** Serves `app` on a fresh loopback port within `scope`; closing the scope closes the port. */
const serveOn = <E, R>(app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>, scope: Scope.Scope) =>
  Effect.gen(function* serve() {
    const server = Context.get(yield* Layer.buildWithScope(NodeHttpServer.layerTest, scope), HttpServer.HttpServer);
    yield* server.serve(app).pipe(Scope.provide(scope));
    return NetAddress.isUnixPathAddress(server.address) ? 0 : server.address.port;
  });

interface Answer {
  readonly body: string;
  readonly error?: string;
  readonly headers: IncomingHttpHeaders;
  readonly status: number;
}

/** One request on a fresh connection, as the balancer opens them; a refused connection is an answer too. */
const send = (
  port: number,
  pathname: string,
  options: {
    body?: Uint8Array;
    expectContinue?: boolean;
    firstData?: Deferred.Deferred<true>;
    headers?: Record<string, string>;
    method?: string;
  } = {},
) =>
  Effect.callback<Answer>((resume) => {
    const { firstData } = options;
    const request = httpRequest(
      {
        agent: false,
        headers: options.expectContinue === true ? { ...options.headers, expect: '100-continue' } : options.headers,
        host: '127.0.0.1',
        method: options.method ?? 'GET',
        path: pathname,
        port,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          if (chunks.length === 0 && firstData !== undefined) {
            Deferred.doneUnsafe(firstData, Effect.succeed(true));
          }
          chunks.push(chunk);
        });
        response.on('end', () =>
          resume(
            Effect.succeed({
              body: Buffer.concat(chunks).toString('utf-8'),
              headers: response.headers,
              status: response.statusCode ?? 0,
            }),
          ),
        );
        response.on('error', (error) =>
          resume(Effect.succeed({ body: '', error: error.message, headers: {}, status: 0 })),
        );
      },
    );
    request.on('error', (error: NodeJS.ErrnoException) =>
      resume(Effect.succeed({ body: '', error: error.code ?? error.message, headers: {}, status: 0 })),
    );
    if (options.expectContinue === true) {
      // As curl does above 1 MiB: the body follows only once the server said 100 Continue.
      request.on('continue', () => {
        request.end(options.body);
      });
    } else {
      request.end(options.body);
    }
  });

const releaseOf = (answer: Answer) =>
  Option.match(decodeEcho(answer.body), {
    onNone: () => `status ${String(answer.status)}`,
    onSome: (echo) => echo.release,
  });

/** Two hosts: `old` (to be superseded) and `new`, each with its own unit and request counter. */
const twoHosts = (console?: TestConsole.TestConsole) =>
  Effect.gen(function* startTwoHosts() {
    const scope = yield* Effect.scope;
    const oldPublic = yield* Scope.fork(scope, 'sequential');
    const oldUnitSeen = yield* Ref.make(0);
    const newUnitSeen = yield* Ref.make(0);
    const oldUnit = yield* serveOn(unitApplication('old', oldUnitSeen), scope);
    const newUnit = yield* serveOn(unitApplication('new', newUnitSeen), scope);
    const published = yield* Ref.make(true);
    const none = Effect.succeed(Option.none<string>());
    const drain = makeSupersedeDrain();
    const oldHost = hostApplication(
      new Map([['crm', unitServedOn(oldUnit)]]),
      published,
      none,
      makeHostRefusalLog(),
      drain,
      oneProcessEach(),
    );
    const newHost = hostApplication(
      new Map([['crm', unitServedOn(newUnit)]]),
      published,
      none,
      makeHostRefusalLog(),
      makeSupersedeDrain(),
      oneProcessEach(),
    );
    const oldPort = yield* serveOn(
      console === undefined ? oldHost : oldHost.pipe(Effect.provideService(Console.Console, console)),
      oldPublic,
    );
    const newPort = yield* serveOn(newHost, scope);
    const supersede = (
      peers: readonly DrainPeer[] = [{ address: '127.0.0.1', port: newPort }],
      duration = Duration.millis(800),
    ) =>
      drainSupersededHost({
        drain,
        duration,
        peers: Effect.succeed(peers),
        publicPort: oldPort,
        revision: 'new-revision',
        stopAccepting: Scope.close(oldPublic, Exit.void),
      });
    /** What the host's stop does after a stop signal ended the drain: it closes the public port. */
    const stopOld = Scope.close(oldPublic, Exit.void);
    return { drain, newPort, newUnitSeen, oldPort, oldUnitSeen, stopOld, supersede };
  });

/** One host with its own `crm` unit (answering `release`), serving until it is superseded. */
const standingHost = (release: string) =>
  Effect.gen(function* startStandingHost() {
    const scope = yield* Effect.scope;
    const publicScope = yield* Scope.fork(scope, 'sequential');
    const seen = yield* Ref.make(0);
    const unit = yield* serveOn(unitApplication(release, seen), scope);
    const published = yield* Ref.make(true);
    const drain = makeSupersedeDrain();
    const app = hostApplication(
      new Map([['crm', unitServedOn(unit)]]),
      published,
      Effect.succeed(Option.none<string>()),
      makeHostRefusalLog(),
      drain,
      oneProcessEach(),
    );
    const port = yield* serveOn(app, publicScope);
    const supersede = (peers: Effect.Effect<readonly DrainPeer[]>, duration = Duration.seconds(10)) =>
      drainSupersededHost({
        drain,
        duration,
        peers,
        publicPort: port,
        revision: 'newer',
        stopAccepting: Scope.close(publicScope, Exit.void),
      });
    return { drain, port, seen, supersede };
  });

const peerAt = (port: number): DrainPeer => ({ address: '127.0.0.1', port });

const startDrain = <A, E, R>(drain: Effect.Effect<A, E, R>, until: SupersedeDrain) =>
  Effect.gen(function* started() {
    const fiber = yield* Effect.forkChild(drain);
    yield* Effect.repeat(until.active, { until: (active) => active });
    return fiber;
  });

it.live(
  'across a hand-over the old port answers every 100 ms sample, first itself, then by the new host; it closes at the stop',
  () =>
    Effect.gen(function* handOver() {
      const console = yield* TestConsole.make;
      const hosts = yield* twoHosts();
      const samples = yield* Ref.make<readonly Answer[]>([]);
      const sampledFrom = yield* Clock.currentTimeMillis;
      // Each sample notes when it started and whether the drain had ended by then, for the failure message.
      const sampled = yield* Ref.make<readonly string[]>([]);
      const sampler = yield* Effect.forkChild(
        Effect.gen(function* sample() {
          const startedAt = (yield* Clock.currentTimeMillis) - sampledFrom;
          const ended = yield* Deferred.isDone(hosts.drain.ended);
          const answer = yield* send(hosts.oldPort, ECHO);
          const tookMillis = (yield* Clock.currentTimeMillis) - sampledFrom - startedAt;
          yield* Ref.update(samples, (all) => [...all, answer]);
          yield* Ref.update(sampled, (all) => [
            ...all,
            `#${String(all.length)} at=${String(startedAt)}ms took=${String(tookMillis)}ms drainEnded=${String(ended)} status=${String(answer.status)} error=${answer.error ?? '-'} release=${releaseOf(answer)}`,
          ]);
        }).pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), times: 11 })),
      );
      yield* Effect.sleep('400 millis');
      // The drain's deadline is out of reach, and only the stop signal after the last sample ends it: no sample can meet
      // a closed listener, however long the machine stalls (a 2 s deadline was met by a sampler stalled for a second).
      // The deadline's own close is the slow-POST test's subject.
      const drain = yield* Effect.forkChild(
        hosts.supersede(undefined, Duration.minutes(10)).pipe(Effect.provideService(Console.Console, console)),
      );
      yield* Fiber.join(sampler);
      const answers = yield* Ref.get(samples);
      const report = (yield* Ref.get(sampled)).join('\n');
      expect(answers.length, report).toBe(12);
      expect(
        answers.every((answer) => answer.status === 200 && answer.error === undefined),
        report,
      ).toBe(true);
      const releases = answers.map(releaseOf);
      expect(releases[0]).toBe('old');
      expect(releases.at(-1)).toBe('new');
      // Once relayed, always relayed: no answer of the old release after the first of the new one.
      expect(releases.slice(releases.indexOf('new')).every((release) => release === 'new')).toBe(true);
      yield* Fiber.interrupt(drain);
      yield* hosts.stopOld;
      expect((yield* send(hosts.oldPort, ECHO)).error).toBe('ECONNREFUSED');
    }),
);

/** Long enough for a held request to have reached its unit, had it not been held. */
const HELD_FOR = Duration.millis(300);

it.live(
  'while Core refuses its release a host holds a request: relayed once superseded, served once it serves again',
  () =>
    Effect.gen(function* holdWhileRefused() {
      const hosts = yield* twoHosts();
      yield* hosts.drain.observe(true);
      const relayed = yield* Effect.forkChild(send(hosts.oldPort, ECHO));
      yield* Effect.sleep(HELD_FOR);
      // Its own unit would answer 503 now: the request waits instead.
      expect(yield* Ref.get(hosts.oldUnitSeen)).toBe(0);
      yield* startDrain(hosts.supersede(undefined, Duration.minutes(10)), hosts.drain);
      expect(releaseOf(yield* Fiber.join(relayed))).toBe('new');
      expect(yield* Ref.get(hosts.oldUnitSeen)).toBe(0);

      const standing = yield* standingHost('old');
      yield* standing.drain.observe(true);
      const served = yield* Effect.forkChild(send(standing.port, ECHO));
      yield* Effect.sleep(HELD_FOR);
      expect(yield* Ref.get(standing.seen)).toBe(0);
      // The publication failed and returned the authority to active: the held request is served here.
      yield* standing.drain.observe(false);
      expect(releaseOf(yield* Fiber.join(served))).toBe('old');
    }),
);

it.live('a read its unit refused just before the authority watch saw the fence is answered by the new release', () =>
  Effect.gen(function* retryRefusedRead() {
    const hosts = yield* twoHosts();
    yield* hosts.drain.observe(false);
    // A write is never sent twice: its unit's refusal reaches the caller as it was.
    expect((yield* send(hosts.oldPort, '/_m/crm/refused', { method: 'POST' })).status).toBe(503);
    const read = yield* Effect.forkChild(send(hosts.oldPort, '/_m/crm/refused'));
    yield* Effect.repeat(Ref.get(hosts.oldUnitSeen), { until: (seen) => seen > 1 });
    // The watch reads the row again and again, as the host's does: from now on it says Core refuses this release.
    yield* Effect.forkChild(hosts.drain.observe(true).pipe(Effect.repeat(Schedule.spaced('20 millis'))));
    yield* startDrain(hosts.supersede(undefined, Duration.minutes(10)), hosts.drain);
    const answer = yield* Fiber.join(read);
    expect(answer.status).toBe(200);
    expect(releaseOf(answer)).toBe('new');
  }),
);

it.live('the drain marker: refused when a draining host receives it, stripped and ignored by a serving host', () =>
  Effect.gen(function* drainMarker() {
    const hosts = yield* twoHosts();
    const served = yield* send(hosts.newPort, ECHO, { headers: { [DRAIN_FORWARDED_HEADER]: '1' } });
    expect(served.status).toBe(200);
    expect(Option.map(decodeEcho(served.body), (echo) => echo.marker)).toEqual(Option.some(false));
    yield* startDrain(hosts.supersede(), hosts.drain);
    const before = yield* Ref.get(hosts.newUnitSeen);
    const refused = yield* send(hosts.oldPort, ECHO, { headers: { [DRAIN_FORWARDED_HEADER]: '1' } });
    expect(refused.status).toBe(503);
    expect(refused.headers['retry-after']).toBe('1');
    expect(refused.headers.connection).toBe('close');
    expect(yield* Ref.get(hosts.newUnitSeen)).toBe(before);
    // A relayed request carries the marker to the new host, which strips it before its unit.
    const relayed = yield* send(hosts.oldPort, ECHO);
    expect(Option.map(decodeEcho(relayed.body), ({ marker, release }) => ({ marker, release }))).toEqual(
      Option.some({ marker: false, release: 'new' }),
    );
  }),
);

it.live('a unit cannot speak for its host: its drain headers never leave the host, and a drain keeps its peer', () =>
  Effect.gen(function* unitSignals() {
    const hosts = yield* twoHosts();
    const direct = yield* send(hosts.newPort, '/_m/crm/signals');
    expect(direct.status).toBe(200);
    expect(direct.headers[DRAIN_REFUSED_HEADER]).toBeUndefined();
    expect(direct.headers[DRAIN_FORWARDED_HEADER]).toBeUndefined();
    yield* startDrain(hosts.supersede(), hosts.drain);
    // Through the drain the serving peer answers as itself, and stays a peer for the next request.
    for (const _ of [1, 2]) {
      const relayed = yield* send(hosts.oldPort, '/_m/crm/signals');
      expect({ body: relayed.body, status: relayed.status }).toEqual({ body: 'new', status: 200 });
      expect(relayed.headers[DRAIN_REFUSED_HEADER]).toBeUndefined();
    }
    expect(yield* hosts.drain.livePeers).toHaveLength(1);
  }),
);

it.live('an empty DNS answer never closes the listener early or sends an upload to a superseded unit', () =>
  Effect.gen(function* noPeer() {
    const hosts = yield* twoHosts();
    const drain = yield* startDrain(hosts.supersede([]), hosts.drain);
    const answer = yield* send(hosts.oldPort, UPLOAD, { body: new Uint8Array(16), method: 'POST' });
    expect(answer.status).toBe(503);
    expect(answer.headers['retry-after']).toBe('1');
    expect(yield* Ref.get(hosts.oldUnitSeen)).toBe(0);
    yield* Fiber.join(drain);
    expect((yield* send(hosts.oldPort, ECHO)).error).toBe('ECONNREFUSED');
  }),
);

it.live('concurrent requests wait for one discovery, then reach only the new host, once each', () =>
  Effect.gen(function* latePeer() {
    const [old, current] = yield* Effect.all([standingHost('old'), standingHost('new')]);
    const lookups = yield* Ref.make(0);
    const resolve = Ref.updateAndGet(lookups, (calls) => calls + 1).pipe(
      Effect.map((calls) => (calls === 1 ? [] : [peerAt(current.port)])),
    );
    yield* startDrain(old.supersede(resolve), old.drain);
    const [read, upload] = yield* Effect.all(
      [send(old.port, ECHO), send(old.port, UPLOAD, { body: new Uint8Array(32), method: 'POST' })],
      { concurrency: 2 },
    );
    expect(releaseOf(read)).toBe('new');
    expect(Option.map(decodeEcho(upload.body), ({ bytes, release }) => ({ bytes, release }))).toEqual(
      Option.some({ bytes: 32, release: 'new' }),
    );
    expect(yield* Ref.get(old.seen)).toBe(0);
    expect(yield* Ref.get(current.seen)).toBe(2);
    expect(yield* Ref.get(lookups)).toBe(2);
  }),
);

it.effect('discovery spans a probe plus DNS TTL, then remains recoverable even after the initial timeout', () =>
  Effect.gen(function* delayedDns() {
    for (const delay of [15, 22]) {
      const drain = makeSupersedeDrain();
      const peer = peerAt(3000);
      const published = yield* Ref.make(false);
      const closed = yield* Ref.make(false);
      yield* drainSupersededHost({
        drain,
        duration: Duration.seconds(90),
        peers: Ref.get(published).pipe(Effect.map((ready) => (ready ? [peer] : []))),
        publicPort: 3000,
        revision: 'new',
        stopAccepting: Ref.set(closed, true),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(drain.superseded);
      const waiting = yield* Effect.forkChild(drain.livePeers);
      yield* TestClock.adjust(Duration.seconds(delay));
      expect(yield* Ref.get(closed)).toBe(false);
      expect(yield* drain.active).toBe(true);
      yield* Ref.set(published, true);
      yield* TestClock.adjust('500 millis');
      expect(yield* Fiber.join(waiting)).toEqual(delay === 15 ? [peer] : []);
      expect(yield* drain.refresh).toEqual([peer]);
    }
  }),
);

it.live('the public host relays browser telemetry POSTs intact to the Shell', () =>
  Effect.gen(function* telemetryRelay() {
    const scope = yield* Effect.scope;
    // Two cookies stay two headers, each with its own attributes and its value as the Shell encoded it.
    const setCookies = [
      'i18next=cs; Max-Age=31536000; Path=/; SameSite=Strict',
      'session=a%2Bb%3D; Path=/; Expires=Thu, 01 Jan 2037 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax',
    ];
    const shellPort = yield* serveOn(
      Effect.gen(function* echo() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return HttpServerResponse.text(`${request.method} ${request.url} ${yield* request.text}`, {
          cookies: Cookies.fromSetCookie(setCookies),
          headers: {
            'x-browser-origin': request.headers['origin'] ?? '',
            'x-session': request.headers['cookie'] ?? '',
          },
          status: 201,
        });
      }),
      scope,
    );
    // Route just the selected Shell process to our ephemeral listener, leaving all other origins alone.
    const previous = getGlobalDispatcher();
    const redirect = routingUnitCalls((port) => (port === processPort(SHELL_PORT, 0) ? shellPort : port));
    yield* Effect.acquireRelease(
      Effect.sync(() => setGlobalDispatcher(previous.compose(redirect))),
      () => Effect.sync(() => setGlobalDispatcher(previous)),
    );
    const host = hostApplication(
      new Map(),
      yield* Ref.make(true),
      Effect.succeed(Option.none<string>()),
      makeHostRefusalLog(),
      makeSupersedeDrain(),
      oneProcessEach(),
    );
    const port = yield* serveOn(host, scope);
    const headers = { cookie: 'session=example', host: 'stage.test', origin: 'https://stage.test' };
    for (const suffix of ['enabled', 'v1/logs', 'v1/metrics', 'v1/traces']) {
      const pathname = `/shell-super-app-api/telemetry/${suffix}`;
      const answer = yield* send(port, pathname, { body: Buffer.from('{}'), headers, method: 'POST' });
      expect(answer.status, pathname).toBe(201);
      expect(answer.headers['x-browser-origin']).toBe(headers.origin);
      expect(answer.headers['x-session']).toBe(headers.cookie);
      expect(answer.headers['set-cookie']).toEqual(setCookies);
      expect(answer.body).toBe(`POST ${pathname} {}`);
    }
  }),
);

it.live(
  'the relay target is never chosen by the request: Host, X-Forwarded-* and an absolute-form URL are ignored',
  () =>
    Effect.gen(function* fixedTarget() {
      const hosts = yield* twoHosts();
      yield* startDrain(hosts.supersede(), hosts.drain);
      const answer = yield* send(hosts.oldPort, ECHO, {
        headers: { host: 'evil.example', 'x-forwarded-for': '203.0.113.9', 'x-forwarded-host': 'evil.example' },
      });
      expect(releaseOf(answer)).toBe('new');
      // An absolute-form request line: its host is dropped, its path relayed to the peer.
      const raw = yield* Effect.callback<string>((resume) => {
        const socket = connect(hosts.oldPort, '127.0.0.1', () => {
          socket.write(
            'GET http://evil.example:9/_m/crm/echo HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n',
          );
        });
        const chunks: Buffer[] = [];
        socket.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        socket.on('end', () => resume(Effect.succeed(Buffer.concat(chunks).toString('utf-8'))));
      });
      expect(raw).toMatch(/^HTTP\/1\.1 200/u);
      expect(raw).toContain('"release":"new"');
      expect(raw).toContain('"path":"/echo"');
    }),
);

it.live('a request body streams through the relay to the new host; the old unit never sees it', () =>
  Effect.gen(function* streamedBody() {
    const hosts = yield* twoHosts();
    yield* startDrain(hosts.supersede(), hosts.drain);
    const oldBefore = yield* Ref.get(hosts.oldUnitSeen);
    const body = new Uint8Array(2 * 1024 * 1024).fill(7);
    const answer = yield* send(hosts.oldPort, UPLOAD, { body, method: 'POST' });
    expect(Option.map(decodeEcho(answer.body), ({ bytes, release }) => ({ bytes, release }))).toEqual(
      Option.some({ bytes: body.byteLength, release: 'new' }),
    );
    expect(yield* Ref.get(hosts.oldUnitSeen)).toBe(oldBefore);
  }),
);

it.live('an event stream open on the old release ends when the drain starts, so its client reconnects', () =>
  Effect.gen(function* eventStream() {
    const hosts = yield* twoHosts();
    const stream = yield* Effect.forkChild(send(hosts.oldPort, '/_m/crm/events'));
    yield* Effect.sleep('200 millis');
    yield* startDrain(hosts.supersede(undefined, Duration.seconds(5)), hosts.drain);
    const ended = yield* Fiber.join(stream).pipe(Effect.timeout('2 seconds'));
    expect(ended.status).toBe(200);
    expect(ended.body).toContain('data: old');
    expect(ended.error).toBeUndefined();
  }),
);

it.live('a relay that cannot reach its peer answers the retryable 503 and logs one line', () =>
  Effect.gen(function* failedRelay() {
    const console = yield* TestConsole.make;
    const hosts = yield* twoHosts(console);
    yield* startDrain(hosts.supersede([{ address: '127.0.0.1', port: 9 }]), hosts.drain);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const answer = yield* send(hosts.oldPort, ECHO);
      expect(answer.status).toBe(503);
      expect(answer.headers['retry-after']).toBe('1');
    }
    const lines = (yield* console.errorLines).map(String);
    expect(lines).toHaveLength(1);
  }),
);

it.live('the platform resolver never returns this container itself', () =>
  Effect.gen(function* ownAddress() {
    expect(yield* platformDrainPeers('localhost', 3000)).toEqual([]);
  }),
);

it.live('back-to-back deploys: a host drops a peer that is draining itself and reaches the current one', () =>
  Effect.gen(function* threeHosts() {
    const [a, b, c] = yield* Effect.all([standingHost('a'), standingHost('b'), standingHost('c')]);
    yield* startDrain(b.supersede(Effect.succeed([peerAt(c.port)])), b.drain);
    yield* startDrain(a.supersede(Effect.succeed([peerAt(b.port), peerAt(c.port)])), a.drain);
    expect(releaseOf(yield* send(a.port, ECHO))).toBe('c');
    expect(releaseOf(yield* send(a.port, ECHO))).toBe('c');
    const counts = yield* a.drain.finish;
    expect(counts).toEqual({
      dropped: 1,
      failed: 0,
      forwarded: 2,
      held: 0,
      // The peers were given, so no name was looked up.
      lookups: { empty: 0, failed: 0, peer: 0, self: 0, selfPartial: 0, timeout: 0, unsettled: 0 },
      looped: 0,
      retried: 0,
    });
  }),
);

it.live(
  'a body is never sent twice: after a draining peer saw it the request fails; the next one reaches the current host',
  () =>
    Effect.gen(function* bodyAfterDrainingPeer() {
      const [a, b, c] = yield* Effect.all([standingHost('a'), standingHost('b'), standingHost('c')]);
      yield* startDrain(b.supersede(Effect.succeed([peerAt(c.port)])), b.drain);
      yield* startDrain(a.supersede(Effect.succeed([peerAt(b.port), peerAt(c.port)])), a.drain);
      const body = new Uint8Array(64 * 1024).fill(1);
      const first = yield* send(a.port, UPLOAD, { body, method: 'POST' });
      expect(first.status).toBe(503);
      expect(first.headers['retry-after']).toBe('1');
      const second = yield* send(a.port, UPLOAD, { body, method: 'POST' });
      expect(Option.map(decodeEcho(second.body), ({ bytes, release }) => ({ bytes, release }))).toEqual(
        Option.some({ bytes: body.byteLength, release: 'c' }),
      );
      expect(yield* Ref.get(c.seen)).toBe(1);
    }),
);

it.live('a body moves to the next peer when the connection was refused, before anything was sent', () =>
  Effect.gen(function* bodyAfterRefusedConnection() {
    const [a, c] = yield* Effect.all([standingHost('a'), standingHost('c')]);
    yield* startDrain(a.supersede(Effect.succeed([peerAt(9), peerAt(c.port)])), a.drain);
    const body = new Uint8Array(64 * 1024).fill(2);
    const answer = yield* send(a.port, UPLOAD, { body, method: 'POST' });
    expect(Option.map(decodeEcho(answer.body), ({ bytes, release }) => ({ bytes, release }))).toEqual(
      Option.some({ bytes: body.byteLength, release: 'c' }),
    );
  }),
);

it.live('when every known peer failed the peers are resolved again, at most once per second', () =>
  Effect.gen(function* reResolve() {
    const [a, b, c] = yield* Effect.all([standingHost('a'), standingHost('b'), standingHost('c')]);
    yield* startDrain(b.supersede(Effect.succeed([peerAt(c.port)])), b.drain);
    const answers = yield* Ref.make<readonly (readonly DrainPeer[])[]>([[peerAt(b.port)], [peerAt(c.port)]]);
    const resolver = Ref.modify(
      answers,
      (remaining): readonly [readonly DrainPeer[], readonly (readonly DrainPeer[])[]] => [
        remaining[0] ?? [],
        remaining.length > 1 ? remaining.slice(1) : remaining,
      ],
    );
    yield* startDrain(a.supersede(resolver), a.drain);
    // B refuses as draining; within the second no new answer is asked for.
    expect((yield* send(a.port, ECHO)).status).toBe(503);
    yield* Effect.sleep('1100 millis');
    expect(releaseOf(yield* send(a.port, ECHO))).toBe('c');
  }),
);

/** One raw HTTP/1.1 exchange, so the request line reaches the host exactly as written. */
const rawExchange = (port: number, requestLine: string, headerLines: readonly string[] = []) =>
  Effect.callback<{
    readonly hop: Option.Option<boolean>;
    readonly path: Option.Option<string>;
    readonly status: number;
  }>((resume) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(`${[requestLine, 'Host: stage.test', ...headerLines, 'Connection: close'].join('\r\n')}\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf-8');
      const status = Number(/^HTTP\/1\.1 (?<status>\d{3})/u.exec(text)?.groups?.['status'] ?? 0);
      const body = text.slice(text.indexOf('\r\n\r\n') + 4);
      const echo = decodeEcho(body);
      resume(
        Effect.succeed({
          hop: echo.pipe(Option.map(({ hop }) => hop)),
          path: echo.pipe(Option.map((found) => found.path)),
          status,
        }),
      );
    });
  });

it.live('a request target reaches the unit as received, directly and through a drain; other forms answer 400', () =>
  Effect.gen(function* targetForms() {
    const [old, current] = yield* Effect.all([standingHost('old'), standingHost('new')]);
    const asReceived = [
      ['GET /_m/crm/echo//double HTTP/1.1', '/echo//double'],
      ['GET /_m/crm/echo/%2e%2e/a%2fb/./x?q=a%20b&r=%2F HTTP/1.1', '/echo/%2e%2e/a%2fb/./x?q=a%20b&r=%2F'],
      [String.raw`GET /_m/crm/echo/a\b HTTP/1.1`, String.raw`/echo/a\b`],
      ['GET http://user:secret@evil.example:9/_m/crm/echo//x?y=1 HTTP/1.1', '/echo//x?y=1'],
    ] as const;
    for (const [line, expected] of asReceived) {
      const direct = yield* rawExchange(current.port, line);
      expect({ line, path: direct.path, status: direct.status }).toEqual({
        line,
        path: Option.some(expected),
        status: 200,
      });
    }
    for (const line of [
      'GET //evil.example/_m/crm/echo HTTP/1.1',
      'OPTIONS * HTTP/1.1',
      'GET http://evil.example//x HTTP/1.1',
    ]) {
      expect({ line, status: (yield* rawExchange(current.port, line)).status }).toEqual({ line, status: 400 });
    }
    yield* startDrain(old.supersede(Effect.succeed([peerAt(current.port)])), old.drain);
    for (const [line, expected] of asReceived) {
      const relayed = yield* rawExchange(old.port, line);
      expect({ line, path: relayed.path, status: relayed.status }).toEqual({
        line,
        path: Option.some(expected),
        status: 200,
      });
    }
  }),
);

/** A connection that writes `bytes` and then only waits; resolves with what it read once the server closed it. */
const heldConnection = (port: number, bytes: string, firstData?: Deferred.Deferred<true>) =>
  Effect.callback<string>((resume) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(bytes);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      if (chunks.length === 0 && firstData !== undefined) {
        Deferred.doneUnsafe(firstData, Effect.succeed(true));
      }
      chunks.push(chunk);
    });
    socket.on('close', () => {
      resume(Effect.succeed(Buffer.concat(chunks).toString('utf-8')));
    });
  });

/** An upload whose body never ends: its headers and a first chunk, then nothing; resolves with the response head. */
const unfinishedUpload = (port: number) =>
  Effect.callback<string>((resume) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        'POST /_m/crm/upload HTTP/1.1\r\nHost: stage.test\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n0123456789abcdef\r\n',
      );
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on('close', () => {
      resume(Effect.succeed(Buffer.concat(chunks).toString('utf-8')));
    });
  });

const FIXTURE_PORT_PREFIX = 'PORT ';
const seenFixtureLine = (lines: Ref.Ref<readonly string[]>, prefix: string) =>
  Ref.get(lines).pipe(
    Effect.map((all) => all.find((line) => line.startsWith(prefix))),
    Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: (line) => line !== undefined }),
    Effect.timeout('30 seconds'),
  );

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'on SIGTERM a host ends its relayed event stream and the upload in flight, then closes, well within the bound',
    () =>
      Effect.gen(function* stopSignalHandling() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fixture = path.join(import.meta.dirname, '../integration/fixtures/stop-signal-host.mts');
        const child = yield* spawner.spawn(ChildProcess.make(process.execPath, [fixture], { stderr: 'inherit' }));
        const lines = yield* Ref.make<readonly string[]>([]);
        const stdout = yield* Effect.forkChild(
          child.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) => Ref.update(lines, (all) => [...all, line])),
          ),
        );
        const port = Number((yield* seenFixtureLine(lines, FIXTURE_PORT_PREFIX))?.slice(FIXTURE_PORT_PREFIX.length));
        // The incomplete head is the public server's first socket; wait for it to receive the bytes.
        const halfSent = yield* Effect.forkChild(
          heldConnection(port, 'GET /_m/crm/echo HTTP/1.1\r\nHost: stage.test\r\n'),
        );
        yield* seenFixtureLine(lines, '[fixture] first public socket received bytes');
        const streamStarted = yield* Deferred.make<true>();
        const events = yield* Effect.forkChild(send(port, '/_m/crm/events', { firstData: streamStarted }));
        const upload = yield* Effect.forkChild(unfinishedUpload(port));
        const slowRead = yield* Effect.forkChild(send(port, '/_m/crm/slow'));
        const keepAliveAnswered = yield* Deferred.make<true>();
        const keptAlive = yield* Effect.forkChild(
          heldConnection(
            port,
            'GET /_m/crm/echo HTTP/1.1\r\nHost: stage.test\r\nConnection: keep-alive\r\n\r\n',
            keepAliveAnswered,
          ),
        );
        yield* Effect.all(
          [
            Deferred.await(streamStarted),
            Deferred.await(keepAliveAnswered),
            seenFixtureLine(lines, '[fixture] slow read in flight'),
            seenFixtureLine(lines, '[fixture] upload body in flight'),
          ],
          { concurrency: 'unbounded' },
        ).pipe(Effect.timeout('30 seconds'));
        expect(keptAlive.pollUnsafe()).toBeUndefined();
        expect(halfSent.pollUnsafe()).toBeUndefined();
        yield* child.kill({ forceKillAfter: '25 seconds', killSignal: 'SIGTERM' });
        expect(yield* child.exitCode).toBe(0);
        yield* Fiber.join(stdout);
        const output = yield* Ref.get(lines);
        const stoppedAfter = Number(output.find((line) => line.startsWith('STOPPED '))?.slice('STOPPED '.length));
        // Requests in flight get the finish budget to answer, then what still runs is cut and a half-sent request gets the
        // force-close grace. Bound the host's exit, not the runner's observation of it.
        expect(stoppedAfter).toBeLessThan(
          Duration.toMillis(PUBLIC_PORT_FINISH_BUDGET) + Duration.toMillis(PUBLIC_PORT_FORCE_CLOSE_AFTER) + 1000,
        );
        const slow = yield* Fiber.join(slowRead);
        expect(slow.status).toBe(200);
        expect(slow.body).toBe('slow');
        expect(yield* Fiber.join(keptAlive)).toMatch(/^HTTP\/1\.1 200 /u);
        expect(yield* Fiber.join(halfSent)).toBe('');
        const stream = yield* Fiber.join(events);
        expect(stream.status).toBe(200);
        expect(stream.error).toBeUndefined();
        expect(stream.body).toContain('data: tick');
        // The upload may already have reached its unit: a plain 502, never an invitation to retry it.
        const cut = yield* Fiber.join(upload);
        expect(cut).toMatch(/^HTTP\/1\.1 502 /u);
        expect(cut.toLowerCase()).not.toContain('retry-after');
      }),
  );

  suite.effect(
    'on SIGTERM after the drain deadline closed the listener, a half-sent request still cannot hold the host',
    () =>
      Effect.gen(function* stopAfterDeadline() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fixture = path.join(import.meta.dirname, '../integration/fixtures/stop-signal-host.mts');
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [fixture], {
            env: { FIXTURE_DRAIN_DEADLINE_AFTER_MS: '800' },
            extendEnv: true,
            stderr: 'inherit',
          }),
        );
        const lines = yield* Ref.make<readonly string[]>([]);
        yield* Effect.forkChild(
          child.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) => Ref.update(lines, (all) => [...all, line])),
          ),
        );
        const port = Number((yield* seenFixtureLine(lines, FIXTURE_PORT_PREFIX))?.slice(FIXTURE_PORT_PREFIX.length));
        // A request head that never ends, opened before the deadline; the listener then closes under it.
        const halfSent = yield* Effect.forkChild(
          heldConnection(port, 'GET /_m/crm/echo HTTP/1.1\r\nHost: stage.test\r\n'),
        );
        yield* seenFixtureLine(lines, '[fixture] drain deadline: listener closed');
        const started = yield* Clock.currentTimeMillis;
        yield* child.kill({ forceKillAfter: '25 seconds', killSignal: 'SIGTERM' });
        const stoppedAfter = (yield* Clock.currentTimeMillis) - started;
        expect(yield* child.exitCode).toBe(0);
        // The finish budget and the force-close grace, then every connection is closed: the server's shutdown returned at
        // once (no listener left).
        expect(stoppedAfter).toBeLessThan(
          Duration.toMillis(PUBLIC_PORT_FINISH_BUDGET) + Duration.toMillis(PUBLIC_PORT_FORCE_CLOSE_AFTER) + 1000,
        );
        expect(yield* Fiber.join(halfSent)).toBe('');
      }),
  );
});

it.live('an Expect: 100-continue upload of 2 MiB reaches its unit, directly and through a drain', () =>
  Effect.gen(function* expectContinue() {
    const [old, current] = yield* Effect.all([standingHost('old'), standingHost('new')]);
    const body = new Uint8Array(2 * 1024 * 1024).fill(3);
    const direct = yield* send(current.port, UPLOAD, { body, expectContinue: true, method: 'POST' });
    expect(Option.map(decodeEcho(direct.body), ({ bytes, release }) => ({ bytes, release }))).toEqual(
      Option.some({ bytes: body.byteLength, release: 'new' }),
    );
    yield* startDrain(old.supersede(Effect.succeed([peerAt(current.port)])), old.drain);
    const relayed = yield* send(old.port, UPLOAD, { body, expectContinue: true, method: 'POST' });
    expect(Option.map(decodeEcho(relayed.body), ({ bytes, release }) => ({ bytes, release }))).toEqual(
      Option.some({ bytes: body.byteLength, release: 'new' }),
    );
  }),
);

it.live(
  'headers a Connection header names, and proxy credentials, never pass a relay, directly or through a drain',
  () =>
    Effect.gen(function* hopByHop() {
      const [old, current] = yield* Effect.all([standingHost('old'), standingHost('new')]);
      const headers = ['Connection: x-hop-secret', 'X-Hop-Secret: 1', 'Proxy-Authorization: Basic dXNlcjpwYXNz'];
      const direct = yield* rawExchange(current.port, 'GET /_m/crm/echo HTTP/1.1', headers);
      expect(direct.status).toBe(200);
      expect(direct.hop).toEqual(Option.some(false));
      yield* startDrain(old.supersede(Effect.succeed([peerAt(current.port)])), old.drain);
      const relayed = yield* rawExchange(old.port, 'GET /_m/crm/echo HTTP/1.1', headers);
      expect(relayed.status).toBe(200);
      expect(relayed.hop).toEqual(Option.some(false));
    }),
);

/** A content-hashed build file the browser may keep for good, without the unit's own timings. */
const expectKept = (answer: Answer) => {
  expect(answer.status).toBe(200);
  expect(answer.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  expect(answer.headers['server-timing']).toBeUndefined();
};

it.live(
  'relays a module build file with browser caching, directly and through a drain, judged by its original target',
  () =>
    Effect.gen(function* buildFilesKept() {
      const [old, current] = yield* Effect.all([standingHost('old'), standingHost('new')]);
      // The original target carries the module prefix; the unit is asked for `/static/js/…` only.
      const asset = '/_m/crm/static/js/s.a5d64c6353.js';
      const page = '/_m/crm/static/js/page.a5d64c6353.js';
      expectKept(yield* send(current.port, asset));
      expect((yield* send(current.port, page)).headers['cache-control']).toBeUndefined();
      yield* startDrain(old.supersede(Effect.succeed([peerAt(current.port)])), old.drain);
      expectKept(yield* send(old.port, asset));
      expect((yield* send(old.port, page)).headers['cache-control']).toBeUndefined();
    }),
);

it.effect('a failed lease renewal retries promptly, resets its cadence on success and stops at takeover', () =>
  Effect.gen(function* retryRenewal() {
    const drain = makeSupersedeDrain();
    const attempts = yield* Ref.make(0);
    const console = yield* TestConsole.make;
    yield* renewWhileHolding({
      interval: Duration.hours(6),
      renew: Ref.updateAndGet(attempts, (n) => n + 1).pipe(
        Effect.flatMap((n) => (n === 2 ? Effect.void : Effect.fail('renewal unavailable'))),
      ),
      superseded: drain.superseded,
    }).pipe(Effect.provideService(Console.Console, console), Effect.forkChild);
    yield* TestClock.adjust('6 hours');
    expect(yield* Ref.get(attempts)).toBe(1);
    yield* TestClock.adjust('1 minute');
    expect(yield* Ref.get(attempts)).toBe(2);
    yield* TestClock.adjust('359 minutes');
    expect(yield* Ref.get(attempts)).toBe(2);
    yield* TestClock.adjust('1 minute');
    expect(yield* Ref.get(attempts)).toBe(3);
    yield* Deferred.succeed(drain.superseded, true);
    yield* TestClock.adjust('1 day');
    expect(yield* Ref.get(attempts)).toBe(3);
  }),
);

it.effect('a superseded host never writes the authority again, however long it lives', () =>
  Effect.gen(function* neverRenewsAgain() {
    const console = yield* TestConsole.make;
    const drain = makeSupersedeDrain();
    const writes = yield* Ref.make(0);
    const renewal = yield* Effect.forkChild(
      renewWhileHolding({
        interval: Duration.hours(6),
        renew: Ref.update(writes, (count) => count + 1),
        superseded: drain.superseded,
      }).pipe(Effect.provideService(Console.Console, console)),
    );
    yield* TestClock.adjust('6 hours');
    yield* TestClock.adjust('6 hours');
    expect(yield* Ref.get(writes)).toBe(2);
    yield* Deferred.succeed(drain.superseded, true);
    yield* TestClock.adjust('365 days');
    expect(yield* Ref.get(writes)).toBe(2);
    // It idles: the host neither exits (an exit would let the platform restart this old release) nor publishes.
    expect(renewal.pollUnsafe()).toBeUndefined();
  }),
);

const MARKER_NAME = 'first-boot';

it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'a process restarted in a container a newer release superseded never publishes; its own release does',
    () =>
      Effect.gen(function* restartGuard() {
        const fs = yield* FileSystem.FileSystem;
        const marker = path.join(yield* fs.makeTempDirectoryScoped(), MARKER_NAME);
        yield* TestClock.adjust('1 hour');
        const first = yield* containerBoot(marker);
        expect(first.restart).toBe(false);
        const bootedAt = first.firstBootMillis;
        // The old release published a minute after the container booted; a newer one took over 20 minutes later.
        const ownActivated = { activatedAtMillis: bootedAt + 60_000, revision: 'old' };
        const newerActivated = { activatedAtMillis: bootedAt + 21 * 60_000, revision: 'newer' };
        yield* TestClock.adjust('30 minutes');
        // The process crashes and the platform restarts it inside the same container.
        const restart = yield* containerBoot(marker);
        expect(restart).toEqual({ firstBootMillis: bootedAt, restart: true });
        const mayPublish = (holder: Option.Option<{ activatedAtMillis: number; revision: string }>) =>
          restartMayPublish({ boot: Option.some(restart), holder, ownRevision: 'old' });
        expect(mayPublish(Option.some(newerActivated))).toBe(false);
        // The release that holds the row restarts and renews as before.
        expect(mayPublish(Option.some(ownActivated))).toBe(true);
        // Crashed before it ever published: the release that held the row then is older than this container.
        expect(mayPublish(Option.some({ activatedAtMillis: bootedAt - 3_600_000, revision: 'older' }))).toBe(true);
        expect(mayPublish(Option.none())).toBe(true);
        // A first boot, and a host without a marker (local runs), publish as before.
        for (const boot of [Option.some(first), Option.none()]) {
          expect(restartMayPublish({ boot, holder: Option.some(newerActivated), ownRevision: 'old' })).toBe(true);
        }
        // A later restart still reads the first boot, not the restart.
        yield* TestClock.adjust('2 hours');
        expect((yield* containerBoot(marker)).firstBootMillis).toBe(bootedAt);
      }),
  );
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('a first-boot marker that cannot be read or written costs one WARN and counts as a first boot', () =>
    Effect.gen(function* unusableMarker() {
      const console = yield* TestConsole.make;
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      yield* TestClock.adjust('1 hour');
      // Unwritable: its directory does not exist (a new container with no usable /tmp).
      const unwritable = path.join(directory, 'missing', MARKER_NAME);
      // Unreadable: a directory stands where the marker is (a restarted container whose marker went bad).
      const unreadable = path.join(directory, MARKER_NAME);
      yield* fs.makeDirectory(unreadable);
      for (const marker of [unwritable, unreadable]) {
        const boot = yield* containerBoot(marker).pipe(Effect.provideService(Console.Console, console));
        expect(boot).toEqual({ firstBootMillis: 3_600_000, restart: false });
        // A first boot publishes, whatever the row says.
        expect(
          restartMayPublish({
            boot: Option.some(boot),
            holder: Option.some({ activatedAtMillis: 7_200_000, revision: 'newer' }),
            ownRevision: 'old',
          }),
        ).toBe(true);
      }
      const lines = (yield* console.errorLines).map(String);
      expect(lines).toHaveLength(2);
    }),
  );
});

const minutes = (count: number) => count * 60_000;

it('a container whose deploy ran out of time never takes the authority from the release that serves', () => {
  // STABLE, 25 December 2026: the container started at 06:51:41, its fifth boot published at 07:06:52, 11 s after the
  // platform had failed the deploy and 5 s before it stopped the container.
  const started = Date.UTC(2026, 11, 25, 6, 51, 41);
  const boot = Option.some({ firstBootMillis: started, restart: true });
  const running = Option.some({ activatedAtMillis: started - minutes(480), revision: 'running' });
  const closesAt = takeoverClosesAt({ boot, holder: running, ownRevision: 'new' });
  expect(closesAt).toEqual(Option.some(started + minutes(13)));
  expect(Date.UTC(2026, 11, 25, 7, 6, 52)).toBeGreaterThan(Option.getOrThrow(closesAt));
  // The first boot of the same container had all the time it needed.
  expect(Date.UTC(2026, 11, 25, 6, 53, 31)).toBeLessThan(Option.getOrThrow(closesAt));
});

it('only a takeover from another release is bound to the deploy', () => {
  const old = Option.some({ firstBootMillis: 0, restart: true });
  const holder = Option.some({ activatedAtMillis: minutes(3), revision: 'own' });
  // A crash months later: the release that holds the row renews and serves again.
  expect(takeoverClosesAt({ boot: old, holder, ownRevision: 'own' })).toEqual(Option.none());
  // The first release of an environment replaces nobody, and a local run has no first-boot marker.
  expect(takeoverClosesAt({ boot: old, holder: Option.none(), ownRevision: 'own' })).toEqual(Option.none());
  expect(takeoverClosesAt({ boot: Option.none(), holder, ownRevision: 'other' })).toEqual(Option.none());
});

it.layer(NodeServices.layer)((suite) => {
  suite.effect('the host counts with the readiness limit the platform applies to the app service', () =>
    Effect.gen(function* readinessLimit() {
      const fs = yield* FileSystem.FileSystem;
      const zerops = yield* fs.readFileString(path.join(import.meta.dirname, '../../zerops.yaml'));
      const app = zerops.slice(zerops.indexOf('- setup: app\n'));
      const limit = /readinessCheck:[\s\S]*?failureTimeout: (?<minutes>\d+)m\n/u.exec(app)?.groups?.['minutes'];
      expect(Duration.minutes(Number(limit))).toEqual(DEPLOY_READINESS_LIMIT);
    }),
  );
});

it.effect('a host publishes first freely, then only while the authority still names its own revision', () =>
  Effect.gen(function* publicationGuard() {
    const drain = makeSupersedeDrain();
    const allowed = (
      ownRevision: Option.Option<string>,
      activeRevision: Effect.Effect<Option.Option<string>, string>,
    ) => publicationAllowed({ activeRevision, ownRevision, superseded: drain.superseded });
    expect(yield* allowed(Option.none(), Effect.succeed(Option.some('other')))).toBe(true);
    expect(yield* allowed(Option.some('own'), Effect.succeed(Option.some('own')))).toBe(true);
    expect(yield* allowed(Option.some('own'), Effect.succeed(Option.some('newer')))).toBe(false);
    expect(yield* allowed(Option.some('own'), Effect.succeed(Option.none()))).toBe(false);
    expect(yield* allowed(Option.some('own'), Effect.fail('database unavailable'))).toBe(false);
    yield* Deferred.succeed(drain.superseded, true);
    expect(yield* allowed(Option.some('own'), Effect.succeed(Option.some('own')))).toBe(false);
    expect(yield* allowed(Option.none(), Effect.succeed(Option.none()))).toBe(false);
  }),
);

it.live(
  "the drain deadline is not a stop: a slow POST in flight gets the peer's real answer, sent to the peer once",
  () =>
    Effect.gen(function* deadlineWithRequestInFlight() {
      const [old, current] = yield* Effect.all([standingHost('old'), standingHost('new')]);
      yield* startDrain(old.supersede(Effect.succeed([peerAt(current.port)]), Duration.millis(500)), old.drain);
      const before = yield* Ref.get(current.seen);
      const answer = yield* send(old.port, '/_m/crm/slow', { body: new Uint8Array(1024).fill(5), method: 'POST' });
      expect(answer.status).toBe(200);
      expect(Option.map(decodeEcho(answer.body), ({ bytes, release }) => ({ bytes, release }))).toEqual(
        Option.some({ bytes: 1024, release: 'new' }),
      );
      expect((yield* Ref.get(current.seen)) - before).toBe(1);
      // After the deadline the listener no longer accepts.
      expect((yield* send(old.port, ECHO)).error).toBe('ECONNREFUSED');
    }),
);

/** A loopback port nothing listens on yet: bound once by the OS, then released. */
const freePort = Effect.scoped(NodeSocketServer.make({ host: '127.0.0.1', port: 0 })).pipe(
  Effect.map(({ address }) => (NetAddress.isUnixPathAddress(address) ? 0 : address.port)),
  Effect.orDie,
);

/** Copies every chunk `from` reads to `to` until `from` closes. */
const copyBytes = (from: Socket.Socket, to: Socket.Socket) =>
  Effect.gen(function* copy() {
    const reader = yield* from.reader;
    const writer = yield* to.writer;
    return yield* reader.pull.pipe(Effect.flatMap(writer.writeAll), Effect.forever);
  });

/** Pipes one accepted connection to `target` in both directions until either side closes. */
const pipeToTarget = (client: Socket.Socket, target: number) =>
  Effect.scoped(
    Effect.gen(function* pipeConnection() {
      const upstream = yield* NodeSocket.makeNet({ host: '127.0.0.1', port: target });
      yield* Effect.raceFirst(copyBytes(client, upstream), copyBytes(upstream, client)).pipe(Effect.ignore);
    }),
  );

/** From now on, `port` accepts connections and pipes their bytes to `target`: a listener that came up late. */
const lateListener = (port: number, target: number) =>
  Effect.gen(function* listenLate() {
    const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port }).pipe(Effect.orDie);
    yield* server.run((client) => pipeToTarget(client, target)).pipe(Effect.forkScoped);
  });

it.live('a peer that refused the connection once is tried again after the next resolution', () =>
  Effect.gen(function* lateNewHost() {
    const [a, c] = yield* Effect.all([standingHost('a'), standingHost('c')]);
    const port = yield* freePort;
    yield* startDrain(a.supersede(Effect.succeed([peerAt(port)])), a.drain);
    // The new host's listener is not up yet: nothing reached it, so the caller may retry.
    expect((yield* send(a.port, ECHO)).status).toBe(503);
    yield* lateListener(port, c.port);
    yield* Effect.sleep('1100 millis');
    expect(releaseOf(yield* send(a.port, ECHO))).toBe('c');
  }),
);

it.live('an empty DNS answer at supersede is asked again, and the drain proceeds once the new host resolves', () =>
  Effect.gen(function* dnsLag() {
    const [a, c] = yield* Effect.all([standingHost('a'), standingHost('c')]);
    const answers = yield* Ref.make<readonly (readonly DrainPeer[])[]>([[], [], [peerAt(c.port)]]);
    const resolver = Ref.modify(
      answers,
      (remaining): readonly [readonly DrainPeer[], readonly (readonly DrainPeer[])[]] => [
        remaining[0] ?? [],
        remaining.length > 1 ? remaining.slice(1) : remaining,
      ],
    );
    yield* startDrain(a.supersede(resolver), a.drain);
    expect(releaseOf(yield* send(a.port, ECHO))).toBe('c');
  }),
);
