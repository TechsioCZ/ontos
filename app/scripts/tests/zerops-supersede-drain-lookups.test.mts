import { Cause, Console, Deferred, Duration, Effect, Fiber } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock, TestConsole } from 'effect/testing';

import { drainSupersededHost, makeSupersedeDrain, platformDrainPeers } from '../zerops/supersede-drain.mts';
import type { NameQuestions } from '../zerops/supersede-drain.mts';

// A retiring host that finds no successor says so with a count of peers alone. How the lookups of its search ended
// tells a service name that still lists only this container from one that lists nobody and from a failing resolver.

const OWN = '127.0.0.1';
/** An address of the range kept for documentation: no container has it. */
const PEER = '192.0.2.7';
const FOUND = [{ address: PEER, port: 3000 }];
const finds = (...addresses: readonly string[]) => Effect.succeed(addresses);
/** A question the resolver answers with an error of this code; its text names an address, which nobody may log. */
const fails = (code: string) =>
  Effect.fail(new Cause.UnknownError(Object.assign(new Error(`query ${code} ${PEER}`), { code })));
const silent = Effect.never;
const noAddress = fails('ENODATA');

type Question = keyof NameQuestions;
type Answers = Readonly<Record<Question, ReturnType<NameQuestions[Question]>>>;
const namesOf = (answers: Answers, asked: Question[] = []): NameQuestions => {
  const ask = (question: Question) => () =>
    Effect.suspend(() => {
      asked.push(question);
      return answers[question];
    });
  return { lookup: ask('lookup'), resolve4: ask('resolve4'), resolve6: ask('resolve6') };
};

const RECORDS = ['resolve4', 'resolve6'] as const;
const ALL = [...RECORDS, 'lookup'] as const;
const empty = { lookup: fails('ENOTFOUND'), resolve4: fails('ENOTFOUND'), resolve6: noAddress } satisfies Answers;
const failing = {
  lookup: fails('EAI_AGAIN'),
  resolve4: fails('ECONNREFUSED'),
  resolve6: fails('ESERVFAIL'),
} satisfies Answers;
const self = { lookup: silent, resolve4: finds(OWN), resolve6: noAddress } satisfies Answers;
const peer = { lookup: silent, resolve4: finds(OWN, PEER), resolve6: fails('ESERVFAIL') } satisfies Answers;
const mute = { lookup: silent, resolve4: silent, resolve6: silent } satisfies Answers;

it.effect('a lookup is noted once when it begins and once by how it ended, and asks nothing more for it', () =>
  Effect.gen(function* lookupEnds() {
    for (const { answers, end, name, questions } of [
      { answers: empty, end: 'empty', name: 'nobody', questions: ALL },
      { answers: failing, end: 'failed', name: 'only failures', questions: ALL },
      { answers: { ...empty, resolve4: fails('ETIMEOUT') }, end: 'failed', name: 'nobody, one failed', questions: ALL },
      { answers: self, end: 'self', name: 'itself', questions: RECORDS },
      { answers: { ...empty, lookup: finds(OWN) }, end: 'self', name: 'itself by the system', questions: ALL },
      { answers: { ...failing, lookup: finds(OWN) }, end: 'selfPartial', name: 'itself, both failed', questions: ALL },
      {
        answers: { ...self, resolve6: fails('ESERVFAIL') },
        end: 'selfPartial',
        name: 'itself, one failed',
        questions: RECORDS,
      },
      { answers: peer, end: 'peer', name: 'a peer', questions: RECORDS },
      { answers: { ...failing, lookup: finds(OWN, PEER) }, end: 'peer', name: 'a peer by the system', questions: ALL },
      { answers: { ...peer, resolve4: silent }, end: 'timeout', name: 'no answer in time', questions: RECORDS },
    ] as const) {
      const asked: Question[] = [];
      const noted: string[] = [];
      const note = (step: string) =>
        Effect.sync(() => {
          noted.push(step);
        });
      const lookup = yield* Effect.forkChild(platformDrainPeers('app', 3000, note, namesOf(answers, asked)));
      yield* TestClock.adjust('5 seconds');
      const peers = yield* Fiber.join(lookup);
      expect({ asked, name, noted, peers }).toEqual({
        asked: [...questions],
        name,
        noted: ['begun', end],
        peers: end === 'peer' ? FOUND : [],
      });
    }
  }),
);

/** A drain whose lookups are answered in turn, the last one for good, with the line it ends with. */
const drainedWith = Effect.fnUntraced(function* drainedWith(
  turns: readonly Answers[],
  during: (drain: ReturnType<typeof makeSupersedeDrain>) => Effect.Effect<unknown>,
) {
  const console = yield* TestConsole.make;
  const drain = makeSupersedeDrain();
  const left = [...turns];
  const lookups = { begun: 0 };
  const peers = Effect.suspend(() => {
    lookups.begun += 1;
    const answers = (left.length > 1 ? left.shift() : left[0]) ?? mute;
    return platformDrainPeers('app', 3000, drain.noteLookup, namesOf(answers));
  });
  const drained = yield* drainSupersededHost({
    drain,
    duration: Duration.seconds(90),
    peers,
    publicPort: 3000,
    revision: 'new',
    stopAccepting: Effect.void,
  }).pipe(Effect.provideService(Console.Console, console), Effect.forkChild);
  yield* Deferred.await(drain.superseded);
  yield* during(drain);
  yield* TestClock.adjust('90 seconds');
  yield* Fiber.await(drained);
  const [, end, ...others] = (yield* console.logLines).map(String);
  expect(others).toEqual([]);
  return { begun: lookups.begun, end };
});
const endOf = (lookups: string) =>
  `[app-host] drain ended (deadline): forwarded=0 failed=0 looped=0 dropped=0 held=0 retried=0 ${lookups}; closing public port 3000`;

it.effect('the end of a drain tells how the lookups of its search ended, in the line it always wrote', () =>
  Effect.gen(function* toldAtTheEnd() {
    const masked = { ...failing, lookup: finds(OWN) };
    const told = yield* drainedWith([empty, failing, mute, self, masked, peer, failing], (drain) =>
      Effect.gen(function* searchThenRefresh() {
        yield* TestClock.adjust('8 seconds');
        expect(yield* drain.livePeers).toEqual(FOUND);
        // The search is over: what later requests look up again is not of it.
        for (const _ of [1, 2, 3]) {
          yield* TestClock.adjust('1 second');
          expect(yield* drain.refresh).toEqual([]);
        }
      }),
    );
    expect(told.end).toBe(
      endOf('dnsPeer=1 dnsSelf=1 dnsSelfPartial=1 dnsEmpty=1 dnsFailed=1 dnsTimeout=1 dnsUnsettled=0'),
    );
    expect(told.begun).toBe(9);
  }),
);

it.effect('a lookup that the end of the search cuts is told as unsettled, whatever its answer is later', () =>
  Effect.gen(function* cutLookup() {
    const answer = yield* Deferred.make<readonly string[]>();
    const late = { ...mute, resolve4: Deferred.await(answer), resolve6: noAddress };
    // Three lookups of five seconds, half a second apart; the fourth has three and a half until the search ends.
    const told = yield* drainedWith([mute, mute, mute, late], (drain) =>
      Effect.gen(function* answeredTooLate() {
        yield* TestClock.adjust('20 seconds');
        expect(yield* drain.livePeers).toEqual([]);
        yield* Deferred.succeed(answer, [PEER]);
        yield* TestClock.adjust('1 second');
        expect(yield* drain.livePeers).toEqual([]);
      }),
    );
    expect(told).toEqual({
      begun: 4,
      end: endOf('dnsPeer=0 dnsSelf=0 dnsSelfPartial=0 dnsEmpty=0 dnsFailed=0 dnsTimeout=3 dnsUnsettled=1'),
    });
  }),
);
