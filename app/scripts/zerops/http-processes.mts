/**
 * Split owners across at most two Node heaps. Each API bundle inlines workspace runtime and schema
 * code; duplicating the full set in both heaps cost nearly 2 GB private memory per process on STABLE.
 * Shards have disjoint ports, so every owner has one listener at replica zero and runs its own background
 * work. Callers need only the replica count, never the shard assignment. Pool budgets still span shards.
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
  owners: 1,
  ownerShards: Math.min(MAX_OWNER_PROCESSES, Math.max(1, cores - 1)),
  search: SEARCH_PROCESSES,
  shell: SHELL_PROCESSES,
});

type HttpProcesses = ReturnType<typeof httpProcessesFor>;
const MAX_HTTP_PROCESSES: HttpProcesses = {
  owners: 1,
  ownerShards: MAX_OWNER_PROCESSES,
  search: SEARCH_PROCESSES,
  shell: SHELL_PROCESSES,
};

export interface UnitProcess {
  readonly replica: number;
  readonly role: Exclude<keyof HttpProcesses, 'ownerShards'>;
  readonly units: readonly HostedUnit[];
}

/** Keep topology order within each shard, including in the packaged-entry proof. */
export const unitProcessPlan = (
  units: readonly HostedUnit[],
  counts: HttpProcesses = MAX_HTTP_PROCESSES,
): readonly UnitProcess[] => {
  const group = (role: UnitProcess['role'], selected: readonly HostedUnit[]) =>
    Array.from({ length: selected.length === 0 ? 0 : counts[role] }, (_, replica) => ({
      replica,
      role,
      units: selected,
    }));
  const owners = units.filter(({ id }) => id !== SHELL_ID && !SEARCH_UNIT_IDS.has(id));
  const shards = Array.from({ length: counts.ownerShards }, (_, shard) =>
    owners.filter((_unit, index) => index % counts.ownerShards === shard),
  );
  return [
    ...group(
      'shell',
      units.filter(({ id }) => id === SHELL_ID),
    ),
    ...group(
      'search',
      units.filter(({ id }) => SEARCH_UNIT_IDS.has(id)),
    ),
    ...shards.flatMap((entries) => group('owners', entries)),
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
