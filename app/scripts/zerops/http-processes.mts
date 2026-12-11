/**
 * How many processes of the app host serve HTTP for the owners, and how many for the Shell.
 *
 * Measured on DEV (2026-12-11): one storefront search costs about 0.95 s of CPU in the owners process and 0.8 s in the
 * Shell, each a single Node event loop, so the container served about one search a second on any number of cores and
 * 50 in flight all met the 10 s edge deadline. Each role now runs on half the container's cores, at least one process:
 * four dedicated cores give two owner and two Shell processes. Each set shares its units' loopback ports
 * (`reusePort`), so the kernel spreads connections between them; the first process of each set alone runs the
 * background work (`ONTOS_BACKGROUND_WORK`, packages/core-runtime/src/runtime/background-work.ts).
 *
 * Every process opens its pools up to the process cap (`ONTOS_DATABASE_POOL_MAX_CONNECTIONS`), so the host divides the
 * container's cap between the processes of a set: a release opens no more connections than with one process each.
 *
 * Memory (2026-12-11, one process each): owners 2.0 GiB RSS, Shell 0.57 GiB, Outbox host 0.39 GiB, this host 0.18 GiB.
 * Two processes per role take about 5.8 GiB; the DEV container scales to 8 GiB (ops/zerops-dev/resources.mjs). More
 * than two per role does not fit, so a container that starts on more cores still runs two.
 */
import os from 'node:os';

import { Effect, FileSystem, Option } from 'effect';

/** Processes per role that fit the DEV container's memory ceiling (see above). */
export const MAX_HTTP_PROCESSES = 2;

/** cgroup v2 `cpu.max`: `<quota> <period>` in microseconds, or `max <period>` (no quota). */
export const parseCgroupCpuMax = (text: string): Option.Option<number> => {
  const [quota, period] = text.trim().split(/\s+/u).map(Number);
  return quota !== undefined && period !== undefined && quota > 0 && period > 0
    ? Option.some(Math.ceil(quota / period))
    : Option.none();
};

/** Half the cores, at least one and at most what memory allows. */
export const httpProcessesFor = (cores: number): number =>
  Math.min(MAX_HTTP_PROCESSES, Math.max(1, Math.floor(cores / 2)));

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
