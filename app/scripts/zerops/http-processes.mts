/**
 * How many processes of the app host serve HTTP for the owners, and how many for the Shell.
 *
 * Measured on DEV (2026-12-11, before the storefront fast path): one storefront search cost about 0.95 s of CPU in the
 * owners process and 0.8 s in the Shell, so each role ran on half the cores. The fast path (docs/architecture/search/
 * OVERVIEW.md, "Release protocol") leaves the Shell nothing to do per warm storefront search: the edge and Commerce
 * Search reuse one five-second storefront search read, so the Shell mints at most one per client and company every five
 * seconds. The owners now take every core but one, up to what memory allows, and the Shell keeps one process. Each set shares its units'
 * loopback ports (`reusePort`), so the kernel spreads connections between them; the first process of each set alone
 * runs the background work (`ONTOS_BACKGROUND_WORK`, packages/core-runtime/src/runtime/background-work.ts).
 *
 * Every process opens its pools up to the process cap (`ONTOS_DATABASE_POOL_MAX_CONNECTIONS`), so the host divides the
 * container's cap between the processes of a set: a release opens no more connections than with one process each.
 *
 * Memory (2026-12-11, one process each): owners 2.0 GiB RSS, Shell 0.57 GiB, Outbox host 0.39 GiB, this host 0.18 GiB.
 * Measured on DEV (2026-12-11): three owner processes and one Shell grew past what Zerops had granted the container
 * (5.9 of its 8 GiB ceiling, autoscaling follows usage) and were OOM-killed under 50 storefront searches in flight, a
 * restart of the whole app. Two owner processes and one Shell take about 5.1 GiB, less than the two-and-two layout
 * before; a third owner process needs a higher DEV memory floor (ops/zerops-dev/resources.mjs).
 */
import os from 'node:os';

import { Effect, FileSystem, Option } from 'effect';

/** Owner processes that fit the DEV container's memory ceiling (see above). */
export const MAX_OWNER_PROCESSES = 2;

/** cgroup v2 `cpu.max`: `<quota> <period>` in microseconds, or `max <period>` (no quota). */
export const parseCgroupCpuMax = (text: string): Option.Option<number> => {
  const [quota, period] = text.trim().split(/\s+/u).map(Number);
  return quota !== undefined && period !== undefined && quota > 0 && period > 0
    ? Option.some(Math.ceil(quota / period))
    : Option.none();
};

/** The owner and Shell processes for `cores`: the owners every core but one, at least one and at most what fits. */
export const httpProcessesFor = (cores: number) => ({
  owners: Math.min(MAX_OWNER_PROCESSES, Math.max(1, cores - 1)),
  shell: 1,
});

/** The replica indexes of a set of `processes`: the first (0) runs the background work. */
export const replicasOf = (processes: number): readonly number[] =>
  Array.from({ length: processes }, (_, replica) => replica);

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
