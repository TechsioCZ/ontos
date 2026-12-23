/**
 * How many processes of the app host serve HTTP for the owners, for storefront search and for the Shell.
 *
 * Measured on DEV (2026-12-11, before the storefront fast path): one storefront search cost about 0.95 s of CPU in the
 * owners process and 0.8 s in the Shell, so each role ran on half the cores. The fast path (docs/architecture/search/
 * OVERVIEW.md, "Release protocol") leaves the Shell nothing to do per warm storefront search: the edge and Commerce
 * Search reuse one five-second storefront search read, so the Shell mints at most one per client and company every five
 * seconds. The owners now take every core but one, up to what memory allows, and the Shell keeps one process. The first
 * process of each set alone runs the background work (`ONTOS_BACKGROUND_WORK`,
 * packages/core-runtime/src/runtime/background-work.ts).
 *
 * Load across the processes of a set: each process also serves its units on its own ports (`processPort`). The host
 * sends each public request to the process of its set with the fewest requests in flight; an owner process keeps its
 * calls to the owner units in itself and spreads its calls to the Shell over the Shell processes in turn; the Shell
 * spreads its calls to the owners over the owner processes in turn. Measured on DEV (2026-12-11, two owner processes):
 * with only the shared `reusePort` ports, the kernel placed each kept-alive connection once and the callers reused the
 * first idle one, so one owner process ran about 75% busy and the other far less while 50 storefront searches waited.
 * The shared ports stay for every other caller (the Outbox host).
 *
 * Every process opens its pools up to the process cap (`ONTOS_DATABASE_POOL_MAX_CONNECTIONS`), so the host divides the
 * container's cap between the processes of a set: a release opens no more connections than with one process each.
 *
 * Memory (2026-12-11, one process each): owners 2.0 GiB RSS, Shell 0.57 GiB, Outbox host 0.39 GiB, this host 0.18 GiB.
 * Measured on DEV (2026-12-11): three owner processes and one Shell grew past what Zerops had granted the container
 * (5.9 of its 8 GiB ceiling, autoscaling follows usage) and were OOM-killed under 50 storefront searches in flight, a
 * restart of the whole app. Two owner processes and one Shell take about 5.1 GiB, less than the two-and-two layout
 * before; with one storefront search process of its own this run is about 5 GiB.
 * Capacity testing (2026-12-12 to 2026-12-22) held DEV's floor at 8 GiB and its cores at 8: three owner processes
 * (about 1.9 GiB each), two Shell processes (about 0.5 GiB each) and later two owner plus four storefront search
 * processes (about 0.45 GiB each at rest) took about 7 GiB and made DEV cost about twice STABLE. Those settings were
 * reverted on 2026-12-22 with the resource floor (ops/zerops-dev/resources.mjs): two owner processes, one storefront
 * search process and one Shell process.
 */
import os from 'node:os';

import { Effect, FileSystem, Option } from 'effect';

import { SHELL_ID } from './hosted-units.mts';
import type { HostedUnit } from './hosted-units.mts';

/**
 * The storefront search set (2026-12-12): the units every storefront search runs in, the Storefront API edge and Commerce
 * Search, are served by processes of their own. Measured on DEV with three owner processes of all owner units (about 2
 * GiB of RSS each, mostly the bundled code of 26 units), 50 storefront searches in flight kept the three busy at 0.74 to
 * 0.93 of a core while the container had cores to spare: memory, not cores, capped the processes that serve storefront
 * search. A process of these two units alone holds far less, so one of them plus two owner processes and one Shell fit
 * the app's 4..8 GiB envelope; capacity testing used four on its 8 GiB floor.
 */
export const SEARCH_UNIT_IDS: ReadonlySet<string> = new Set(['commerce-storefront-api', 'commerce-search']);
/** Owner, storefront search and Shell processes that fit the DEV app's 4..8 GiB envelope (see above). */
export const MAX_OWNER_PROCESSES = 2;
export const SEARCH_PROCESSES = 1;
export const SHELL_PROCESSES = 1;

/** cgroup v2 `cpu.max`: `<quota> <period>` in microseconds, or `max <period>` (no quota). */
export const parseCgroupCpuMax = (text: string): Option.Option<number> => {
  const [quota, period] = text.trim().split(/\s+/u).map(Number);
  return quota !== undefined && period !== undefined && quota > 0 && period > 0
    ? Option.some(Math.ceil(quota / period))
    : Option.none();
};

/**
 * The owner, storefront search and Shell processes for `cores`: the owners every core but one, at least one and at
 * most what memory allows; the storefront search set and the Shell stay at what the container fits.
 */
export const httpProcessesFor = (cores: number) => ({
  owners: Math.min(MAX_OWNER_PROCESSES, Math.max(1, cores - 1)),
  search: SEARCH_PROCESSES,
  shell: SHELL_PROCESSES,
});

type HttpProcesses = ReturnType<typeof httpProcessesFor>;
const MAX_HTTP_PROCESSES: HttpProcesses = {
  owners: MAX_OWNER_PROCESSES,
  search: SEARCH_PROCESSES,
  shell: SHELL_PROCESSES,
};

export interface UnitProcess {
  readonly replica: number;
  readonly role: keyof HttpProcesses;
  readonly units: readonly HostedUnit[];
}

/**
 * The host and the packaged-entry check use the same process boundaries and import order. Owners load
 * serially within a process, from opposite ends across replicas: shared ports can serve the complete
 * composition while the replicas finish loading the other half. Replica zero retains background work.
 */
export const unitProcessPlan = (
  units: readonly HostedUnit[],
  counts: HttpProcesses = MAX_HTTP_PROCESSES,
): readonly UnitProcess[] => {
  const group = (role: keyof HttpProcesses, selected: readonly HostedUnit[]) =>
    Array.from({ length: selected.length === 0 ? 0 : counts[role] }, (_, replica) => ({
      replica,
      role,
      units: role === 'owners' && replica === 1 ? selected.toReversed() : selected,
    }));
  return [
    ...group(
      'shell',
      units.filter(({ id }) => id === SHELL_ID),
    ),
    ...group(
      'search',
      units.filter(({ id }) => SEARCH_UNIT_IDS.has(id)),
    ),
    ...group(
      'owners',
      units.filter(({ id }) => id !== SHELL_ID && !SEARCH_UNIT_IDS.has(id)),
    ),
  ];
};

/** The per-process pool cap when `processes` share the container's cap; never below one connection. */
export const sharedPoolCap = (containerCap: number, processes: number): number =>
  Math.max(1, Math.floor(containerCap / processes));

/** The cores this container may use: its CPU affinity, bounded by its cgroup quota when it has one. */
export const readContainerCores = Effect.gen(function* readContainerCores() {
  const fs = yield* FileSystem.FileSystem;
  const quota = yield* fs.readFileString('/sys/fs/cgroup/cpu.max').pipe(
    Effect.map(parseCgroupCpuMax),
    Effect.orElseSucceed(() => Option.none<number>()),
  );
  const affinity = os.availableParallelism();
  return Option.match(quota, { onNone: () => affinity, onSome: (cores) => Math.min(cores, affinity) });
});

/** How far above a unit's shared port each process of a set serves it alone: process `r` at `port + (r + 1) * stride`. */
export const PROCESS_PORT_STRIDE = 10_000;

/** The port on which process `replica` of its set alone serves the unit of `port`. */
export const processPort = (port: number, replica: number): number => port + (replica + 1) * PROCESS_PORT_STRIDE;

/**
 * Which process of a set serves the next public request: the one with the fewest requests in flight, the ties taken in
 * turn. A request counts from its pick until its unit answered with its status and headers (`release`).
 */
export const balanceProcesses = (processes: number) => {
  const inFlight = Array.from({ length: processes }, () => 0);
  let turn = 0;
  return {
    pick: (): number => {
      let picked = turn;
      for (let step = 1; step < processes; step += 1) {
        const candidate = (turn + step) % processes;
        if ((inFlight[candidate] ?? 0) < (inFlight[picked] ?? 0)) {
          picked = candidate;
        }
      }
      inFlight[picked] = (inFlight[picked] ?? 0) + 1;
      turn = (picked + 1) % processes;
      return picked;
    },
    release: (replica: number): void => {
      inFlight[replica] = (inFlight[replica] ?? 0) - 1;
    },
  };
};
export type ProcessBalancer = ReturnType<typeof balanceProcesses>;
