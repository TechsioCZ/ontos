/**
 * V8 old-space limits for the app host's long-running Node children, derived from the container's memory.
 *
 * Node sizes every process's heap limit by itself (about 1.5 GiB each on stage), so four processes may grow to about
 * twice the container and V8 never collects under pressure: the cgroup throttles at `memory.high` and swaps instead.
 * The host reads the cgroup limit once at start and gives each capped role a fixed share of it. Each share leaves the
 * process's non-heap memory (code, native buffers, sockets; RSS is well above heap) and the other processes room.
 *
 * Shares (MiB of old space at a 2.95 GiB / 4 GiB container):
 * - Shell 25 %, 512..1024 → 752 / 1024. Observed RSS 410–480 MB, so its heap is at most that: ≥ 1.5× headroom.
 * - Outbox worker 25 %, 512..1024 → 752 / 1024. Observed RSS 310–350 MB: ≥ 2.1× headroom; its search rebuilds and
 *   refreshes read in pages, and a heap stop here stops the whole container, so it gets the Shell's share.
 * - Owners 1536 MiB, whatever the container. Measured on DEV (2026-12-12/13, 24 units per process, runtime.summary in
 *   the app log): 0.90-1.0 GB heap at idle after major collections, up to 1.24 GB under storefront load, RSS
 *   1.6-1.8 GB, flat for hours at idle. 1.5 GiB stays above that peak but bounds each of the two owner processes below
 *   Node's own 2.2 GiB at 8 GiB, where V8 would defer major collections and let each grow by another 0.7 GB.
 *   The owners also get a 64 MiB semi-space (V8 derives at most 16 MiB from the heap limit). Storefront reads
 *   allocate about 14 MiB each; with eight overlapping, the default young generation promoted 1.06 MiB per read to old
 *   space, 64 MiB promoted 0.60 MiB (minor collections 102 → 51, GC time 296 → 150 ms per 240 reads). It costs at most
 *   2 × 64 MiB of RSS while busy. 32 MiB measured no different from the default.
 * - Storefront search processes (the two search units alone) 4 %, 256..320 → 320 at 8 GiB, with V8's default young
 *   generation. They hold about 140 MB at idle and fall back to about 180 MB after a major collection under load, yet
 *   with Node's own 2.2 GiB limit and the owners' 64 MiB semi-space each grew to 850 MB RSS within a minute of 50
 *   listing searches in flight on DEV (2026-12-13), and four of them next to the two owner processes (1.7 GB RSS each),
 *   the two Shells and the Outbox worker OOM-killed the whole 8 GiB container. Capped, each stays near 520 MB RSS
 *   (320 old space, 48 young, about 150 code and buffers), so the four fit in the 2.3 GB the rest leaves.
 */
import os from 'node:os';

import { Effect, FileSystem, Option, Schema } from 'effect';

const MIB = 1024 * 1024;
/** Whole 16 MiB steps: a limit a few bytes off does not change the flag. */
const STEP_MIB = 16;

export const HeapLimitedRole = Schema.Literals(['outbox', 'owners', 'search', 'shell']);

interface HeapShare {
  readonly maximumMiB: number;
  readonly minimumMiB: number;
  readonly share: number;
}

export const HEAP_SHARES: Readonly<Record<typeof HeapLimitedRole.Type, HeapShare>> = Object.freeze({
  outbox: Object.freeze({ maximumMiB: 1024, minimumMiB: 512, share: 0.25 }),
  owners: Object.freeze({ maximumMiB: 1536, minimumMiB: 1536, share: 0 }),
  search: Object.freeze({ maximumMiB: 320, minimumMiB: 256, share: 0.04 }),
  shell: Object.freeze({ maximumMiB: 1024, minimumMiB: 512, share: 0.25 }),
});

/** cgroup v2 writes a byte count or the literal `max` (no limit). Anything else is not a limit. */
export const parseCgroupMemoryLimit = (text: string): Option.Option<number> => {
  const value = text.trim();
  if (!/^\d+$/u.test(value)) {
    return Option.none();
  }
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) && bytes > 0 ? Option.some(bytes) : Option.none();
};

/**
 * The memory this container may use without being throttled: the lower of `memory.max` and `memory.high`, or the
 * machine's memory when neither is a number (no cgroup v2, or both `max`).
 */
export const containerMemoryBytes = (cgroupFiles: readonly Option.Option<string>[], totalMemoryBytes: number) => {
  const limits = cgroupFiles.flatMap((file) => file.pipe(Option.flatMap(parseCgroupMemoryLimit), Option.toArray));
  return limits.length === 0 ? totalMemoryBytes : Math.min(...limits);
};

export const heapLimitMiB = (role: typeof HeapLimitedRole.Type, memoryBytes: number): number => {
  const { maximumMiB, minimumMiB, share } = HEAP_SHARES[role];
  const steps = Math.floor(((memoryBytes / MIB) * share) / STEP_MIB);
  return Math.min(maximumMiB, Math.max(minimumMiB, steps * STEP_MIB));
};

/** The owners' young generation (see above); like the heap flags it precedes the script. */
export const OWNERS_SEMI_SPACE_MIB = 64;
export const OWNERS_YOUNG_GENERATION_ARGUMENTS: readonly string[] = [
  `--max-semi-space-size=${String(OWNERS_SEMI_SPACE_MIB)}`,
];

/** The Node flag for a capped role; it precedes the script so Node, not the script, reads it. */
export const heapLimitArguments = (role: typeof HeapLimitedRole.Type, memoryBytes: number): readonly string[] => [
  `--max-old-space-size=${String(heapLimitMiB(role, memoryBytes))}`,
];

const CGROUP_FILES = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.high'];

/** Read once at host start; an unreadable file is an absent limit. */
export const readContainerMemoryBytes = Effect.gen(function* readContainerMemoryBytes() {
  const fs = yield* FileSystem.FileSystem;
  const files = yield* Effect.forEach(CGROUP_FILES, (file) => fs.readFileString(file).pipe(Effect.option), {
    concurrency: 1,
  });
  return containerMemoryBytes(files, os.totalmem());
});
