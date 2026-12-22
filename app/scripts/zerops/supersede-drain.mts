/**
 * The hand-over of a superseded app host. When a newer release publishes the authority, the Zerops balancer still
 * sends this container public traffic until the new container passed its readiness probe (every 10 s) and the
 * balancer was reconfigured (measured: about 18 s). Closing the public port at once turned that window into 502s.
 *
 * Instead the old host keeps its public port open for `SUPERSEDED_DRAIN` and relays every request to the app
 * container(s) of the same service that hold the new release, found through the platform's internal DNS name of
 * the app service with this container's own addresses excluded, on the fixed public port. The relay never serves
 * the old release: Core refuses an old release's governed reads and writes once the new one published, and the old
 * owners are bypassed entirely. When no other container resolves, the port closes at once, as before.
 *
 * Internal callers (`http://app:3000`) reach either container during the drain, and both answer with the new
 * release: the new one directly, the old one by relaying to it.
 *
 * Before that, from the new release's enter-draining commit to its promote, Core refuses this release's reads and
 * writes while the new one does not serve yet. The host's authority watch (every 100 ms) sees it, and public requests
 * wait (`hold`) instead of reaching units that would answer 503: once the newer revision holds the row they are
 * relayed to it, and if the publication failed and the row is active again they are served here. A safe request a
 * unit refused before the watch saw the fence is sent once more after the authority settled.
 *
 * The old host's control port stops reporting ready once it loses authority. The public port still relays requests:
 * `deploy.readinessCheck` decides when the NEW container takes traffic, not when the old one leaves.
 *
 * The NEW container uses exactly that: once it took the authority from a running release, it reports ready only when
 * it settled (`reportReadyOnceSettled`). From its publication on it already serves all traffic, cold, through the old
 * host's relay. Zerops stopped the old container 15-16 s after the new one reported ready (at its publication, then)
 * and killed it 5.0 s after the stop signal (`=> 9 (killed)`, stage 2026-11-27 02:44:52 and 02:52:29), cutting what it
 * still relayed: that cut landed in the new container's first, slowest seconds (02:52: relayed reads waited 5-16 s,
 * one Symmy read answered 502).
 */
import { promises as dns } from 'node:dns';
import { networkInterfaces } from 'node:os';

import {
  Clock,
  Console,
  Context,
  Deferred,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
} from 'effect';

/**
 * How long a superseded host relays: the new container's readiness hold (at most `TAKEOVER_READY_MAX`), the readiness
 * probe period (`zerops.yaml` app `retryPeriod: 10s`) and the balancer's reconfiguration (measured: about 8 s), with
 * room to spare. A stop signal ends it earlier: the platform stops the old container only once traffic moved to the new
 * one.
 */
export const SUPERSEDED_DRAIN = Duration.seconds(90);

/** Marks a request relayed by a draining host; a draining host never relays it again. Never reaches a unit. */
export const DRAIN_FORWARDED_HEADER = 'x-ontos-drain-forwarded';

/**
 * Marks a draining host's refusal of a relayed request, so the host that relayed it drops that peer for the rest of
 * its drain and tries the next one (two deploys in a row: the middle container drains too).
 */
export const DRAIN_REFUSED_HEADER = 'x-ontos-drain-refused';

/** Peers are resolved again only when every known one failed, and then at most once per second. */
export const DRAIN_PEER_RESOLVE_INTERVAL = Duration.seconds(1);

/** At supersede, an empty DNS answer is asked again every 500 ms for 5 s before the port closes. */
export const DRAIN_PEER_FIRST_RESOLVE_RETRY = Duration.millis(500);
export const DRAIN_PEER_FIRST_RESOLVE_ATTEMPTS = 10;

/** The app service's hostname on the project's internal network (`zerops-import.yaml`). */
export const APP_SERVICE_HOSTNAME = 'app';

export const DRAIN_FORWARD_CONNECT_TIMEOUT = Duration.seconds(2);
/** The direct relay's own bound: a relayed request waits for its answer as long as a direct one would. */
export const DRAIN_FORWARD_HEADERS_TIMEOUT = Duration.seconds(60);

/** A peer container the drain relays to: an address from the internal DNS and the fixed public port. */
export interface DrainPeer {
  readonly address: string;
  readonly port: number;
}

interface DrainCounts {
  readonly dropped: number;
  readonly failed: number;
  readonly forwarded: number;
  /** Requests that waited while Core refused this release, before they were relayed or served. */
  readonly held: number;
  readonly looped: number;
  /** Safe requests a unit of this release answered 5xx while Core refused it, sent again once the authority settled. */
  readonly retried: number;
}

/**
 * The longest a request waits while Core refuses this release and no relay has begun: a drain between native releases
 * takes well under a second, so this bounds only a publication that hangs. Past it the request goes on as before.
 */
export const REFUSED_RELEASE_HOLD = Duration.seconds(10);
/** How often a held request looks at the authority watch's latest reading again. */
const HOLD_POLL = Duration.millis(20);
/** How long a request waits for the authority watch's next reading before it decides without one. */
const NEXT_READING_WAIT = Duration.seconds(1);

const peerKey = ({ address, port }: DrainPeer) => `${address}:${String(port)}`;

/**
 * Public requests waiting for their unit's answer (its status line and headers), each by when it was sent. A streamed
 * body (an event stream, a download) no longer counts once its headers arrived.
 */
export interface UnitWaits {
  /** How long the request waiting longest has waited, in milliseconds; 0 when none waits. */
  readonly longest: (now: number) => number;
  readonly track: <A, E, R>(waiting: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

const makeUnitWaits = (): UnitWaits => {
  const sent = new Set<{ readonly at: number }>();
  return {
    longest: (now) => {
      let longest = 0;
      for (const { at } of sent) {
        longest = Math.max(longest, now - at);
      }
      return longest;
    },
    track: (waiting) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((at) => {
          const entry = { at };
          sent.add(entry);
          return waiting.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                sent.delete(entry);
              }),
            ),
          );
        }),
      ),
  };
};

/**
 * Whether this host relays, and to whom. `superseded` completes when the drain starts (relayed event streams of the
 * old release end then, so a browser reconnects to the new one); `ended` completes when it ends (in-flight relays
 * are cut then, before the port closes). A peer that refused as draining itself, or refused the connection, is
 * dropped for the rest of the drain; `refresh` asks the resolver again, at most once per second.
 */
export interface SupersedeDrain {
  readonly active: Effect.Effect<boolean>;
  readonly begin: (peers: readonly DrainPeer[], resolve: Effect.Effect<readonly DrainPeer[]>) => Effect.Effect<void>;
  /**
   * Completes first when the public port closes (a stop): the listener closes and event streams end, while finite
   * requests already dispatched keep their answers until `stopping`.
   */
  readonly closing: Deferred.Deferred<true>;
  readonly count: (outcome: keyof DrainCounts) => Effect.Effect<void>;
  /**
   * `draining`: the peer refused as a draining host itself, and stays dropped for the rest of the drain. `refused`: it
   * refused the connection (a new host's listener a few milliseconds late), and is tried again after the next
   * resolution.
   */
  readonly drop: (peer: DrainPeer, reason: 'draining' | 'refused') => Effect.Effect<void>;
  readonly ended: Deferred.Deferred<true>;
  readonly finish: Effect.Effect<DrainCounts>;
  /**
   * Waits while Core refuses this release (its own authority is draining, or a newer one took the row and the relay has
   * not begun yet), until it serves again, the relay began, the host stops or `REFUSED_RELEASE_HOLD` passed. Without
   * an authority watch it never waits.
   */
  readonly hold: Effect.Effect<void>;
  readonly livePeers: Effect.Effect<readonly DrainPeer[]>;
  /** The authority watch's reading: whether Core refuses this release now. Logs each change. */
  readonly observe: (refused: boolean) => Effect.Effect<void>;
  readonly refresh: Effect.Effect<readonly DrainPeer[]>;
  /**
   * Whether Core refuses this release, as the authority watch reads it next (a refusal a unit just answered may be
   * newer than the last reading); false without a watch, or when no reading comes within `NEXT_READING_WAIT`. Once
   * superseded: whether a relay runs, which can answer instead.
   */
  readonly refusedNow: Effect.Effect<boolean>;
  /**
   * Completes once a stopping public port gave its requests in flight their time (after `closing`): every relayed
   * response still running is cut and every relay still waiting for its answer (an upload in flight) answers, so the
   * port's graceful close never waits on them.
   */
  readonly stopping: Deferred.Deferred<true>;
  readonly superseded: Deferred.Deferred<true>;
  /** The public requests this host's units still owe an answer: after a takeover, the readiness hold reads them. */
  readonly waits: UnitWaits;
}

interface DrainState {
  readonly active: boolean;
  readonly dropped: ReadonlySet<string>;
  readonly peers: readonly DrainPeer[];
  readonly refused: ReadonlySet<string>;
  readonly resolve: Effect.Effect<readonly DrainPeer[]>;
  readonly resolvedAt: number;
}

export const makeSupersedeDrain = (): SupersedeDrain => {
  const state = Ref.makeUnsafe<DrainState>({
    active: false,
    dropped: new Set(),
    peers: [],
    refused: new Set(),
    resolve: Effect.succeed([]),
    resolvedAt: 0,
  });
  const counts = Ref.makeUnsafe<DrainCounts>({ dropped: 0, failed: 0, forwarded: 0, held: 0, looped: 0, retried: 0 });
  const superseded = Deferred.makeUnsafe<true>();
  const ended = Deferred.makeUnsafe<true>();
  const closing = Deferred.makeUnsafe<true>();
  const stopping = Deferred.makeUnsafe<true>();
  /** The authority watch's latest reading; `readings` counts them, so a caller can wait for the next one. */
  const refusedReading = Ref.makeUnsafe(false);
  const readings = Ref.makeUnsafe(0);
  const settled = Effect.gen(function* settledRelease() {
    return (
      !(yield* Ref.get(refusedReading)) || (yield* Deferred.isDone(superseded)) || (yield* Deferred.isDone(closing))
    );
  });
  const live = ({ dropped, peers, refused }: DrainState) =>
    peers.filter((peer) => !dropped.has(peerKey(peer)) && !refused.has(peerKey(peer)));
  const count = (outcome: keyof DrainCounts) =>
    Ref.update(counts, (current) => ({ ...current, [outcome]: current[outcome] + 1 }));
  return {
    active: Ref.get(state).pipe(Effect.map(({ active }) => active)),
    begin: (peers, resolve) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          Ref.update(state, (current) => ({ ...current, active: peers.length > 0, peers, resolve, resolvedAt: now })),
        ),
        Effect.andThen(Deferred.succeed(superseded, true)),
        Effect.asVoid,
      ),
    closing,
    count,
    drop: (peer, reason) =>
      Ref.modify(state, (current) => {
        const key = peerKey(peer);
        if (current.dropped.has(key) || (reason === 'refused' && current.refused.has(key))) {
          return [false, current];
        }
        return reason === 'draining'
          ? [true, { ...current, dropped: new Set([...current.dropped, key]) }]
          : [true, { ...current, refused: new Set([...current.refused, key]) }];
      }).pipe(Effect.flatMap((added) => (added ? count('dropped') : Effect.void))),
    ended,
    // The drain stays active after its end: a request still arriving on a connection that was open when the listener
    // closed is relayed too, never served by this superseded release.
    finish: Deferred.succeed(ended, true).pipe(Effect.andThen(Ref.get(counts))),
    hold: Effect.gen(function* holdWhileRefused() {
      if (yield* settled) {
        return;
      }
      yield* count('held');
      yield* Effect.gen(function* waitUntilSettled() {
        while (!(yield* settled)) {
          yield* Effect.sleep(HOLD_POLL);
        }
      }).pipe(Effect.timeout(REFUSED_RELEASE_HOLD), Effect.ignore);
    }),
    livePeers: Ref.get(state).pipe(Effect.map(live)),
    observe: (next) =>
      Ref.getAndSet(refusedReading, next).pipe(
        Effect.tap(() => Ref.update(readings, (seen) => seen + 1)),
        Effect.flatMap((previous) =>
          previous === next
            ? Effect.void
            : Console.log(
                next
                  ? '[app-host] Core refuses this release now (its authority drains or was replaced): public requests wait for the authority to settle'
                  : '[app-host] this release serves again: held public requests are served here',
              ),
        ),
      ),
    refresh: Effect.gen(function* refreshPeers() {
      const now = yield* Clock.currentTimeMillis;
      const current = yield* Ref.get(state);
      if (now - current.resolvedAt < Duration.toMillis(DRAIN_PEER_RESOLVE_INTERVAL)) {
        return live(current);
      }
      const peers = yield* current.resolve;
      // A peer that only refused a connection gets another chance; a draining one does not.
      const next = yield* Ref.updateAndGet(state, (latest) => ({
        ...latest,
        peers,
        refused: new Set<string>(),
        resolvedAt: now,
      }));
      return live(next);
    }),
    refusedNow: Effect.gen(function* refusedAfterNextReading() {
      // Superseded, the watch has ended: Core refuses this release for good, and only a relay can answer instead.
      if (yield* Deferred.isDone(superseded)) {
        return (yield* Ref.get(state)).active;
      }
      const seen = yield* Ref.get(readings);
      if (seen === 0) {
        return false;
      }
      const next = yield* Ref.get(readings).pipe(
        Effect.repeat({ schedule: Schedule.spaced(HOLD_POLL), until: (current) => current > seen }),
        Effect.timeout(NEXT_READING_WAIT),
        Effect.option,
      );
      return Option.isSome(next) && (yield* Ref.get(refusedReading));
    }),
    stopping,
    superseded,
    waits: makeUnitWaits(),
  };
};

interface SupersedeDrainsId {
  readonly SupersedeDrains: never;
}
/** This host's hand-over state, shared by its public port, its relays and its authority loop. */
export const SupersedeDrains = Context.Service<SupersedeDrainsId, SupersedeDrain>(
  '@app/scripts/zerops/SupersedeDrains',
);

/** A fresh hand-over state for one host process. */
export const SupersedeDrainsLive = Layer.sync(SupersedeDrains, makeSupersedeDrain);

const ownAddresses = () =>
  new Set(Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map(({ address }) => address)));

/**
 * The other containers of the app service: the internal DNS answer for the service hostname (the resolver's own
 * records, then the system lookup that also applies the search domain), without this container's addresses.
 * Nothing taken from a request ever chooses the target.
 */
export const platformDrainPeers = (hostname: string, port: number): Effect.Effect<readonly DrainPeer[]> =>
  Effect.gen(function* resolvePeers() {
    const records = yield* Effect.all(
      [
        Effect.tryPromise(async () => await dns.resolve4(hostname)).pipe(
          Effect.orElseSucceed((): readonly string[] => []),
        ),
        Effect.tryPromise(async () => await dns.resolve6(hostname)).pipe(
          Effect.orElseSucceed((): readonly string[] => []),
        ),
      ],
      { concurrency: 2 },
    ).pipe(Effect.map((answers) => answers.flat()));
    const addresses =
      records.length > 0
        ? records
        : yield* Effect.tryPromise(async () => await dns.lookup(hostname, { all: true })).pipe(
            Effect.map((entries) => entries.map(({ address }) => address)),
            Effect.orElseSucceed((): readonly string[] => []),
          );
    const own = ownAddresses();
    return [...new Set(addresses)].flatMap((address) => (own.has(address) ? [] : [{ address, port }]));
  }).pipe(Effect.timeoutOrElse({ duration: Duration.seconds(5), orElse: () => Effect.succeed([]) }));

const hostLiteral = (address: string) => (address.includes(':') ? `[${address}]` : address);
const describePeers = (peers: readonly DrainPeer[]) =>
  peers.map(({ address, port }) => `${hostLiteral(address)}:${String(port)}`).join(',');

/**
 * Once superseded: relay to the peers for `duration`, or close at once when there is none. A stop signal
 * (interruption) ends the drain early; either way the end is logged with its counts and the port closes.
 */
export const drainSupersededHost = (input: {
  readonly drain: SupersedeDrain;
  readonly duration: Duration.Duration;
  readonly peers: Effect.Effect<readonly DrainPeer[]>;
  readonly publicPort: number;
  readonly revision: string;
  /** Stops accepting connections; requests already relayed finish (only the stop signal cuts them). */
  readonly stopAccepting: Effect.Effect<void>;
}) =>
  Effect.gen(function* drainSuperseded() {
    // The new container's address may reach the internal DNS a moment after its publication: ask again for a while
    // before concluding that there is no other container.
    const peers = yield* input.peers.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(DRAIN_PEER_FIRST_RESOLVE_RETRY),
        times: DRAIN_PEER_FIRST_RESOLVE_ATTEMPTS - 1,
        until: (resolved) => resolved.length > 0,
      }),
    );
    const port = String(input.publicPort);
    if (peers.length === 0) {
      yield* input.drain.begin([], input.peers);
      yield* Console.log(
        `[app-host] superseded by composition ${input.revision}; no other app container resolves; closing public port ${port} now`,
      );
      yield* input.drain.finish;
      return yield* input.stopAccepting;
    }
    const seconds = String(Duration.toSeconds(input.duration));
    yield* input.drain.begin(peers, input.peers);
    yield* Console.log(
      `[app-host] superseded by composition ${input.revision}; drain started: public port ${port} relays to ${String(peers.length)} peer(s) ${describePeers(peers)} for up to ${seconds}s`,
    );
    const end = (reason: string) =>
      input.drain.finish.pipe(
        Effect.flatMap(({ dropped, failed, forwarded, held, looped, retried }) =>
          Console.log(
            `[app-host] drain ended (${reason}): forwarded=${String(forwarded)} failed=${String(failed)} looped=${String(looped)} dropped=${String(dropped)} held=${String(held)} retried=${String(retried)}; closing public port ${port}`,
          ),
        ),
      );
    // On a stop signal the host's own stop closes the port (and cuts what is still relayed); here only the end is told.
    yield* Effect.sleep(input.duration).pipe(Effect.onInterrupt(() => end('stop signal')));
    yield* end('deadline');
    // The deadline is not a stop: event streams end (`finish`), the listener closes, relays in flight finish.
    return yield* input.stopAccepting;
  });

/** When this container first started an app host, and whether this start is a restart inside the same container. */
export interface ContainerBoot {
  readonly firstBootMillis: number;
  readonly restart: boolean;
}

const decodeFirstBoot = Schema.decodeUnknownOption(Schema.NumberFromString);

/**
 * Reads the container's first-boot marker, writing it (this host's clock, in milliseconds) on the first start. The
 * marker lives in container-local storage (`ONTOS_APP_HOST_BOOT_MARKER`, `/tmp` on Zerops): the platform restarts a
 * process inside its container, while every deploy starts new containers without it. An unreadable marker counts as a
 * first boot, which is how a host behaved before the marker existed: it is written again, and when the file cannot be
 * read or written at all, one WARN line says so and the host goes on. The marker never costs availability.
 */
export const containerBoot = (marker: string) =>
  Effect.gen(function* readContainerBoot() {
    const now = yield* Clock.currentTimeMillis;
    const firstBoot = { firstBootMillis: now, restart: false } satisfies ContainerBoot;
    const fs = yield* FileSystem.FileSystem;
    return yield* Effect.gen(function* readOrWriteMarker() {
      const recorded = (yield* fs.exists(marker))
        ? decodeFirstBoot((yield* fs.readFileString(marker)).trim())
        : Option.none<number>();
      if (Option.isSome(recorded)) {
        return { firstBootMillis: recorded.value, restart: true } satisfies ContainerBoot;
      }
      yield* fs.writeFileString(marker, `${String(now)}\n`);
      return firstBoot;
    }).pipe(
      Effect.catch((error) =>
        Console.error(
          `[app-host] WARN first-boot marker ${marker} unusable (${error.reason._tag}); starting as a first boot`,
        ).pipe(Effect.as(firstBoot)),
      ),
    );
  });

/** The release that holds the authority row, and when (database clock, milliseconds) its revision took it. */
export interface AuthorityHolder {
  readonly activatedAtMillis: number;
  readonly revision: string;
}

/**
 * Whether a host that starts may publish its release. A process that crashed and was restarted inside an old
 * container would otherwise publish its old release over the newer one that took the authority meanwhile (the old
 * container is not stopped while its process restarts). So a restart refuses when the row names another revision
 * that took the authority after this container first booted: that release is newer than this container. A first
 * boot, a restart of the release that holds the row, and a restart before any newer release took over publish as
 * before. The two clocks (container and database) only meet across a deploy, minutes apart.
 */
export const restartMayPublish = (input: {
  readonly boot: Option.Option<ContainerBoot>;
  readonly holder: Option.Option<AuthorityHolder>;
  readonly ownRevision: string;
}) =>
  Option.match(input.boot.pipe(Option.filter(({ restart }) => restart)), {
    onNone: () => true,
    onSome: ({ firstBootMillis }) =>
      Option.match(input.holder, {
        onNone: () => true,
        onSome: ({ activatedAtMillis, revision }) =>
          revision === input.ownRevision || activatedAtMillis <= firstBootMillis,
      }),
  });

/**
 * Whether this host may write the authority row now. Never once it was superseded; after its first publication only
 * while the row still names its own revision (a failed read refuses: it cannot prove it still holds the authority).
 * A superseded host that published again would take the authority back from the newer release.
 */
export const publicationAllowed = <E, R>(input: {
  readonly activeRevision: Effect.Effect<Option.Option<string>, E, R>;
  readonly ownRevision: Option.Option<string>;
  readonly superseded: Deferred.Deferred<true>;
}) =>
  Effect.gen(function* allowPublication() {
    if (yield* Deferred.isDone(input.superseded)) {
      return false;
    }
    if (Option.isNone(input.ownRevision)) {
      return true;
    }
    const own = input.ownRevision.value;
    const active = yield* input.activeRevision.pipe(Effect.option, Effect.map(Option.flatten));
    return Option.isSome(active) && active.value === own;
  });

/**
 * Renews the authority every `interval` while this host holds it, and never again once it was superseded: the loop
 * then idles for the rest of the host's life (the host neither exits nor publishes; an exit would let the platform
 * restart this old release, whose boot would publish again).
 */
export const renewWhileHolding = <E, R>(input: {
  readonly interval: Duration.Duration;
  readonly renew: Effect.Effect<unknown, E, R>;
  readonly superseded: Deferred.Deferred<true>;
}): Effect.Effect<never, never, R> =>
  Effect.gen(function* renewAuthority() {
    let delay = input.interval;
    for (;;) {
      const superseded = yield* Effect.raceFirst(
        Effect.sleep(delay).pipe(Effect.as(false)),
        Deferred.await(input.superseded),
      );
      if (superseded) {
        yield* Console.log('[app-host] superseded: this host never renews or publishes the authority again');
        return yield* Effect.never;
      }
      // A transient failure must not cost another six hours. Check supersession before every retry.
      delay = yield* input.renew.pipe(
        Effect.match({
          onFailure: () => Duration.minutes(1),
          onSuccess: () => input.interval,
        }),
      );
    }
  });

/**
 * Bounds of the readiness hold of a container that took the authority from a running release. It reports ready once
 * no request has waited longer than `TAKEOVER_SETTLED_WAIT` for its unit during the last `TAKEOVER_SETTLED_FOR`, but
 * not before `TAKEOVER_READY_MIN` and at the latest at `TAKEOVER_READY_MAX`, both counted from its public port's
 * opening. At 02:52 on 2026-11-27 the stage container's burst (every open browser reloading onto the new release, the
 * Shell's event loop at 94 %, 31 requests queued for 6 pooled connections) lasted about 22 s; in steady state 87 % of
 * the slowest stage read (Symmy `catalog/revision`) answer within 3 s.
 */
export const TAKEOVER_READY_MIN = Duration.seconds(10);
export const TAKEOVER_READY_MAX = Duration.seconds(45);
export const TAKEOVER_SETTLED_WAIT = Duration.seconds(3);
export const TAKEOVER_SETTLED_FOR = Duration.seconds(5);
const TAKEOVER_READY_POLL = Duration.millis(250);

/**
 * Sets `ready` once this container settled after taking over (bounds above), logs when and why, and returns how long
 * the hold took. The old host relays to it meanwhile, so nothing waits for the hold but the old container's stop.
 */
export const reportReadyOnceSettled = (waits: UnitWaits, ready: Ref.Ref<boolean>) =>
  Effect.gen(function* holdReadiness() {
    const opened = yield* Clock.currentTimeMillis;
    const settledWait = Duration.toMillis(TAKEOVER_SETTLED_WAIT);
    let lastLongWait = opened;
    let longestSeen = 0;
    const outcome = yield* Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        const longest = waits.longest(now);
        longestSeen = Math.max(longestSeen, longest);
        if (longest >= settledWait) {
          lastLongWait = now;
        }
        if (now - opened >= Duration.toMillis(TAKEOVER_READY_MAX)) {
          return 'deadline';
        }
        const settled =
          now - opened >= Duration.toMillis(TAKEOVER_READY_MIN) &&
          now - lastLongWait >= Duration.toMillis(TAKEOVER_SETTLED_FOR);
        return settled ? 'settled' : undefined;
      }),
      Effect.delay(TAKEOVER_READY_POLL),
      Effect.repeat({ until: (reached) => reached !== undefined }),
    );
    yield* Ref.set(ready, true);
    const held = (yield* Clock.currentTimeMillis) - opened;
    yield* Console.log(
      `[app-host] took over from a running release; reporting ready after ${String(held)} ms (${outcome ?? 'deadline'}, longest unit wait ${String(longestSeen)} ms)`,
    );
    return held;
  });
