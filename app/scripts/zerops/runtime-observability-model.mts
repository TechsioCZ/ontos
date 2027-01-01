import type { NativePoolOccupancy } from '../../packages/core-runtime/src/db/database-client.ts';
import type { RuntimeJobSample } from '../../packages/core-runtime/src/observability/runtime-jobs.ts';

export const EVENT_LOOP_STALL_MS = 500;
export const GC_STALL_MS = 200;
export const isRuntimeStall = (kind: 'event-loop' | 'gc', durationMs: number) =>
  Number.isFinite(durationMs) && durationMs > (kind === 'gc' ? GC_STALL_MS : EVENT_LOOP_STALL_MS);
export const isSlowRuntimeJob = (sample: RuntimeJobSample) =>
  Number.isFinite(sample.durationMs) && sample.durationMs > sample.thresholdMs;
export const roundMillis = (value: number) => Math.round(value * 100) / 100;

/** Constant space. Job keys and owners are not retained between runs. */
export const createRuntimeSummary = () => {
  let gcCount = 0;
  let gcTotalMs = 0;
  let gcMaxMs = 0;
  let cleanupTicks = 0;
  let jobRuns = 0;
  let slowJobs = 0;
  return {
    gc: (durationMs: number) => {
      if (!Number.isFinite(durationMs) || durationMs < 0) {
        return;
      }
      gcCount += 1;
      gcTotalMs += durationMs;
      gcMaxMs = Math.max(gcMaxMs, durationMs);
    },
    job: (sample: RuntimeJobSample) => {
      jobRuns += 1;
      if (sample.job === 'gateway-assertion-cleanup') {
        cleanupTicks += 1;
      }
      if (isSlowRuntimeJob(sample)) {
        slowJobs += 1;
      }
    },
    take: () => {
      const snapshot = {
        cleanupTicks,
        gcCount,
        gcMaxMs: roundMillis(gcMaxMs),
        gcTotalMs: roundMillis(gcTotalMs),
        jobRuns,
        slowJobs,
      };
      gcCount = 0;
      gcTotalMs = 0;
      gcMaxMs = 0;
      cleanupTicks = 0;
      jobRuns = 0;
      slowJobs = 0;
      return snapshot;
    },
  };
};

interface PoolPressure {
  readonly maxConnections: number;
  peakBulkImportsRunning: number;
  peakBulkImportsWaiting: number;
  peakUsed: number;
  peakWaiting: number;
  readonly poolId: number;
  samples: number;
  waitingSamples: number;
}

/** What each native pool of the process was short of in one window. Bounded by the pools the process opens. */
export const createPoolPressure = () => {
  let pools = new Map<number, PoolPressure>();
  return {
    sample: (occupancy: readonly NativePoolOccupancy[]) => {
      for (const now of occupancy) {
        const { maxConnections, poolId } = now;
        const pool = pools.get(poolId) ?? {
          maxConnections,
          peakBulkImportsRunning: 0,
          peakBulkImportsWaiting: 0,
          peakUsed: 0,
          peakWaiting: 0,
          poolId,
          samples: 0,
          waitingSamples: 0,
        };
        pool.peakBulkImportsRunning = Math.max(pool.peakBulkImportsRunning, now.bulkImportsRunning);
        pool.peakBulkImportsWaiting = Math.max(pool.peakBulkImportsWaiting, now.bulkImportsWaiting);
        pool.peakUsed = Math.max(pool.peakUsed, now.used);
        pool.peakWaiting = Math.max(pool.peakWaiting, now.waiting);
        pool.samples += 1;
        pool.waitingSamples += now.waiting > 0 ? 1 : 0;
        pools.set(poolId, pool);
      }
    },
    /** The pools something waited for since the last call: a checkout, or a bulk import's place. */
    take: () => {
      const short = [...pools.values()].filter((pool) => pool.peakWaiting > 0 || pool.peakBulkImportsWaiting > 0);
      pools = new Map();
      return short;
    },
  };
};

/** Each alert tick starts the next window, even if the previous tick did not report a stall. */
export const createAlertWindow = (start: number, initial: NodeJS.CpuUsage) => {
  let previousAt = start;
  let previousCpu = initial;
  return (now: number, cpu: NodeJS.CpuUsage) => {
    const windowCpuMs = roundMillis((cpu.user + cpu.system - previousCpu.user - previousCpu.system) / 1000);
    const windowMs = roundMillis(now - previousAt);
    previousAt = now;
    previousCpu = cpu;
    return { windowCpuMs, windowMs };
  };
};
