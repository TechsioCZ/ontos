/**
 * The hand-over of a superseded app host. When a newer release publishes the authority, the Zerops balancer still
 * sends this container public traffic until the new container passed its readiness probe (every 10 s) and the
 * balancer was reconfigured (measured: about 18 s). Closing the public port at once turned that window into 502s.
 *
 * Instead the old host keeps its public port open for `SUPERSEDED_DRAIN` and relays every request to the app
 * container(s) of the same service that hold the new release, found through the platform's internal DNS name of
 * the app service with this container's own addresses excluded, on the fixed public port. The relay never serves
 * the old release: Core refuses an old release's governed reads and writes once the new one published, and the old
 * owners are bypassed entirely. While the successor is not yet in DNS, requests share a bounded discovery wait.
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
 * The successor must report ready as soon as its public listener and committed composition are available:
 * Zerops only publishes ready containers in service DNS. Waiting for relayed traffic to settle first delays the
 * very discovery the relay needs.
 */
import { promises as dns } from 'node:dns';
import { networkInterfaces } from 'node:os';

import type { Cause } from 'effect';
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

/** Covers DNS discovery, the readiness probe and balancer reconfiguration. A stop signal ends it earlier. */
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

/** Allow a readiness probe (10 s) and the internal DNS TTL (5 s), plus one slow lookup. */
const DISCOVERY_BUDGET = Duration.seconds(20);
const DISCOVERY_RETRY = Duration.millis(500);
const LOOKUP_LIMIT = Duration.seconds(5);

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

/** How the lookups of the service name ended that the search for the new release made: each is in one of these. */
interface DrainLookups {
  /** Named no container at all, and no question of theirs failed. */
  readonly empty: number;
  /** Named no container, and a question failed. */
  readonly failed: number;
  /** Named another container. */
  readonly peer: number;
  /** Named only this container, and no question failed. */
  readonly self: number;
  /** Named only this container although a question failed, so another one can be missing. */
  readonly selfPartial: number;
  /** Given up after `LOOKUP_LIMIT`. */
  readonly timeout: number;
  /** Begun, and still without an answer when the search ended. */
  readonly unsettled: number;
}
type LookupStep = 'begun' | Exclude<keyof DrainLookups, 'unsettled'>;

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
 * Whether this host relays, and to whom. `superseded` completes when the drain starts (relayed event streams of the
 * old release end then, so a browser reconnects to the new one); `ended` completes when it ends (in-flight relays
 * are cut then, before the port closes). A peer that refused as draining itself, or refused the connection, is
 * dropped for the rest of the drain; `refresh` asks the resolver again, at most once per second.
 */
export interface SupersedeDrain {
  readonly active: Effect.Effect<boolean>;
  /**
   * Completes first when the public port closes (a stop): the listener closes and event streams end, while finite
   * requests already dispatched keep their answers until `stopping`.
   */
  readonly closing: Deferred.Deferred<true>;
  readonly count: (outcome: keyof DrainCounts) => Effect.Effect<void>;
  /** One lookup sequence per hand-over. A timeout releases callers without shutting down the listener. */
  readonly discover: (resolve: Effect.Effect<readonly DrainPeer[]>) => Effect.Effect<readonly DrainPeer[]>;
  /**
   * `draining`: the peer refused as a draining host itself, and stays dropped for the rest of the drain. `refused`: it
   * refused the connection (a new host's listener a few milliseconds late), and is tried again after the next
   * resolution.
   */
  readonly drop: (peer: DrainPeer, reason: 'draining' | 'refused') => Effect.Effect<void>;
  readonly ended: Deferred.Deferred<true>;
  readonly finish: Effect.Effect<DrainCounts & { readonly lookups: DrainLookups }>;
  /**
   * Waits while Core refuses this release (its own authority is draining, or a newer one took the row and the relay has
   * not begun yet), until it serves again, the relay began, the host stops or `REFUSED_RELEASE_HOLD` passed. Without
   * an authority watch it never waits.
   */
  readonly hold: Effect.Effect<void>;
  readonly livePeers: Effect.Effect<readonly DrainPeer[]>;
  /** A lookup began, or how it ended. Only the search for the new release counts: after it nothing is noted. */
  readonly noteLookup: (step: LookupStep) => Effect.Effect<void>;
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
}

interface DrainState {
  readonly dropped: ReadonlySet<string>;
  readonly peers: readonly DrainPeer[];
  readonly refused: ReadonlySet<string>;
  readonly resolve: Effect.Effect<readonly DrainPeer[]>;
  readonly resolvedAt: number;
}

export const makeSupersedeDrain = (): SupersedeDrain => {
  const state = Ref.makeUnsafe<DrainState>({
    dropped: new Set(),
    peers: [],
    refused: new Set(),
    resolve: Effect.succeed([]),
    resolvedAt: 0,
  });
  const counts = Ref.makeUnsafe<DrainCounts>({ dropped: 0, failed: 0, forwarded: 0, held: 0, looped: 0, retried: 0 });
  const search = Ref.makeUnsafe<{ readonly lookups: DrainLookups; readonly open: boolean }>({
    lookups: { empty: 0, failed: 0, peer: 0, self: 0, selfPartial: 0, timeout: 0, unsettled: 0 },
    open: true,
  });
  const endSearch = Ref.updateAndGet(search, ({ lookups }) => ({ lookups, open: false }));
  const superseded = Deferred.makeUnsafe<true>();
  const discovered = Deferred.makeUnsafe<true>();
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
    active: Deferred.isDone(superseded),
    closing,
    count,
    discover: (resolve) =>
      Effect.gen(function* discoverSuccessor() {
        const peers = yield* resolve.pipe(
          Effect.repeat({ schedule: Schedule.spaced(DISCOVERY_RETRY), until: (found) => found.length > 0 }),
          Effect.timeoutOrElse({ duration: DISCOVERY_BUDGET, orElse: () => Effect.succeed([]) }),
        );
        yield* endSearch;
        const resolvedAt = yield* Clock.currentTimeMillis;
        yield* Ref.update(state, (current) => ({ ...current, peers, resolve, resolvedAt }));
        yield* Deferred.succeed(discovered, true);
        return peers;
      }),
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
    finish: Deferred.succeed(ended, true).pipe(
      Effect.andThen(Deferred.succeed(discovered, true)),
      Effect.andThen(Effect.all([Ref.get(counts), endSearch])),
      Effect.map(([counted, { lookups }]) => ({ ...counted, lookups })),
    ),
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
    livePeers: Effect.gen(function* awaitPeers() {
      if ((yield* Deferred.isDone(superseded)) && !(yield* Deferred.isDone(discovered))) {
        yield* count('held');
        yield* Effect.raceFirst(Deferred.await(discovered), Deferred.await(closing));
      }
      return live(yield* Ref.get(state));
    }),
    noteLookup: (step) =>
      Ref.update(search, (current) => {
        const { lookups, open } = current;
        if (!open) {
          return current;
        }
        return step === 'begun'
          ? { lookups: { ...lookups, unsettled: lookups.unsettled + 1 }, open }
          : { lookups: { ...lookups, [step]: lookups[step] + 1, unsettled: lookups.unsettled - 1 }, open };
      }),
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
      if (
        (yield* Deferred.isDone(ended)) ||
        (yield* Deferred.isDone(closing)) ||
        now - current.resolvedAt < Duration.toMillis(DRAIN_PEER_RESOLVE_INTERVAL)
      ) {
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
        return true;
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

type NameQuestion = (hostname: string) => Effect.Effect<readonly string[], Cause.UnknownError>;
/** The questions a lookup asks: the resolver's own records of each family, then the system's. */
export interface NameQuestions {
  readonly lookup: NameQuestion;
  readonly resolve4: NameQuestion;
  readonly resolve6: NameQuestion;
}
const platformNames: NameQuestions = {
  lookup: (hostname) =>
    Effect.tryPromise(async () => await dns.lookup(hostname, { all: true })).pipe(
      Effect.map((entries) => entries.map(({ address }) => address)),
    ),
  resolve4: (hostname) => Effect.tryPromise(async () => await dns.resolve4(hostname)),
  resolve6: (hostname) => Effect.tryPromise(async () => await dns.resolve6(hostname)),
};

/** The resolver's word that the name has no such address: an answer, not a failure. */
const isNoAddress = Schema.is(Schema.Struct({ code: Schema.Literals(['ENODATA', 'ENOTFOUND']) }));
interface NameAnswer {
  readonly addresses: readonly string[];
  readonly failed: boolean;
}
const answerOf = (question: ReturnType<NameQuestion>) =>
  question.pipe(
    Effect.match({
      onFailure: ({ cause }): NameAnswer => ({ addresses: [], failed: !isNoAddress(cause) }),
      onSuccess: (addresses): NameAnswer => ({ addresses, failed: false }),
    }),
  );
/** How a lookup ended that named `peers` other containers; a failure stays told also when another question answered. */
const lookupEnd = (answers: readonly NameAnswer[], peers: number) => {
  if (peers > 0) {
    return 'peer';
  }
  const failed = answers.some((answer) => answer.failed);
  if (answers.every(({ addresses }) => addresses.length === 0)) {
    return failed ? 'failed' : 'empty';
  }
  return failed ? 'selfPartial' : 'self';
};

/**
 * The other containers of the app service: the internal DNS answer for the service hostname (the resolver's own
 * records, then the system lookup that also applies the search domain), without this container's addresses.
 * Nothing taken from a request ever chooses the target. The answer names only peers; `note` is told that the lookup
 * began and how it ended.
 */
export const platformDrainPeers = (
  hostname: string,
  port: number,
  note: SupersedeDrain['noteLookup'] = () => Effect.void,
  names: NameQuestions = platformNames,
): Effect.Effect<readonly DrainPeer[]> =>
  Effect.gen(function* resolvePeers() {
    yield* note('begun');
    const records = yield* Effect.all([answerOf(names.resolve4(hostname)), answerOf(names.resolve6(hostname))], {
      concurrency: 2,
    });
    const answers = records.some(({ addresses }) => addresses.length > 0)
      ? records
      : [...records, yield* answerOf(names.lookup(hostname))];
    const own = ownAddresses();
    const peers = [...new Set(answers.flatMap(({ addresses }) => addresses))].flatMap((address) =>
      own.has(address) ? [] : [{ address, port }],
    );
    yield* note(lookupEnd(answers, peers.length));
    return peers;
  }).pipe(Effect.timeoutOrElse({ duration: LOOKUP_LIMIT, orElse: () => note('timeout').pipe(Effect.as([])) }));

const hostLiteral = (address: string) => (address.includes(':') ? `[${address}]` : address);
const describePeers = (peers: readonly DrainPeer[]) =>
  peers.map(({ address, port }) => `${hostLiteral(address)}:${String(port)}`).join(',');

/**
 * Once superseded: keep the port for `duration`, including discovery of the new release. A stop signal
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
    // Stop local dispatch, renewals and old streams before the very first lookup. The old host may still be the
    // only DNS answer until after the next readiness probe; that is not permission to serve stale owners or close.
    yield* Deferred.succeed(input.drain.superseded, true);
    const port = String(input.publicPort);
    const started = yield* Clock.currentTimeMillis;
    yield* input.drain.discover(input.peers).pipe(
      Effect.flatMap((peers) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) =>
            Console.log(
              `[app-host] superseded by composition ${input.revision}; drain started: public port ${port} found ${String(peers.length)} peer(s) ${describePeers(peers)} after ${String(now - started)} ms`,
            ),
          ),
        ),
      ),
      Effect.forkChild,
    );
    const end = (reason: string) =>
      input.drain.finish.pipe(
        Effect.flatMap(({ dropped, failed, forwarded, held, lookups, looped, retried }) =>
          Console.log(
            `[app-host] drain ended (${reason}): forwarded=${String(forwarded)} failed=${String(failed)} looped=${String(looped)} dropped=${String(dropped)} held=${String(held)} retried=${String(retried)} dnsPeer=${String(lookups.peer)} dnsSelf=${String(lookups.self)} dnsSelfPartial=${String(lookups.selfPartial)} dnsEmpty=${String(lookups.empty)} dnsFailed=${String(lookups.failed)} dnsTimeout=${String(lookups.timeout)} dnsUnsettled=${String(lookups.unsettled)}; closing public port ${port}`,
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
 * How long the platform waits for a new container to report ready before it calls the deploy failed and stops the
 * container: `deploy.readinessCheck.failureTimeout` of the app service (app/zerops.yaml; a test keeps the two equal).
 */
export const DEPLOY_READINESS_LIMIT = Duration.minutes(15);

/**
 * How long before that limit a takeover must be committed. The platform's clock starts before the host writes its
 * first-boot marker (the release is unpacked first), its next probe comes up to 10 s after the host is ready, and a
 * commit may take one statement timeout (30 s).
 */
const TAKEOVER_MARGIN = Duration.minutes(2);

/**
 * The last instant (this container's clock, milliseconds) at which this host may take the authority from another
 * release, or none when its deploy is not what decides.
 *
 * The retiring host gives way for good as soon as it reads another revision: it relays for `SUPERSEDED_DRAIN`, closes
 * its port and never publishes again. A container whose deploy the platform already gave up on is stopped seconds
 * later, so a takeover it still commits leaves nobody serving (STABLE, 25 December 2026: deploy failed at 07:06:41,
 * takeover at 07:06:52, stopped at 07:06:57, nothing served until 07:39). The platform has also let a deploy run past
 * the limit (DEV, 20 December 2026); this host cannot tell which it will do, so it never bets the running release on it.
 *
 * The first boot is what counts, not this process: a restart inside the container does not restart the platform's
 * clock. A host whose own release holds the row takes nothing from anyone, however old its container is, and an empty
 * row has no release to replace.
 */
export const takeoverClosesAt = (input: {
  readonly boot: Option.Option<ContainerBoot>;
  readonly holder: Option.Option<AuthorityHolder>;
  readonly ownRevision: string;
}): Option.Option<number> =>
  Option.isSome(input.holder) && input.holder.value.revision !== input.ownRevision
    ? input.boot.pipe(
        Option.map(
          ({ firstBootMillis }) =>
            firstBootMillis + Duration.toMillis(DEPLOY_READINESS_LIMIT) - Duration.toMillis(TAKEOVER_MARGIN),
        ),
      )
    : Option.none();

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
