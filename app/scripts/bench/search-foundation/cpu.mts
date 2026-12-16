import { Effect, Option } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

/*
 * CPU per request of every app process, the measure the DEV search diagnosis reports (ops/zerops-dev/diagnose-search.sh):
 * the CPU ticks (utime + stime, 10 ms each) each process of the app container spent during a segment of the schedule,
 * divided by the segment's requests. The snapshot is taken by an operator command (`--cpu-snapshot`, in CI an ssh to
 * the app container over the project VPN running `proc-cpu.sh`), so the job measures the very layout DEV runs.
 */

/** Linux reports process CPU in clock ticks of 10 ms (USER_HZ 100). */
const TICK_MS = 10;
const TOP_PROCESSES = 12;

const ROLES = ['app-host', 'node', 'outbox-worker-host', 'owners', 'shell', 'storefront-search', 'other'] as const;
type ProcessRole = (typeof ROLES)[number];

interface ProcessTicks {
  readonly pid: string;
  readonly role: ProcessRole;
  readonly start: number;
  readonly ticks: number;
}

export interface CpuSnapshot {
  readonly cores: number;
  /** The container's cgroup `cpu.max` (`<quota> <period>`, `max <period>` or `unknown`). */
  readonly cpuMax: string;
  /** The host's `/proc/stat` cpu line: user nice system idle iowait irq softirq steal. */
  readonly hostTicks: readonly number[];
  readonly processes: readonly ProcessTicks[];
}

const isCounter = (value: string) => /^(?:0|[1-9]\d{0,15})$/u.test(value) && Number.isSafeInteger(Number(value));
const isQuota = (quota: string, period: string) => (quota === 'max' || isCounter(quota)) && isCounter(period);

const parseProcess = (fields: readonly string[]): ProcessTicks | undefined => {
  const [pid = '', user = '', system = '', start = '', name] = fields;
  if (fields.length !== 5 || !/^[1-9]\d{0,6}$/u.test(pid) || ![user, system, start].every(isCounter)) {
    return undefined;
  }
  const role = ROLES.find((allowed) => allowed === name);
  const ticks = Number(user) + Number(system);
  return role !== undefined && Number.isSafeInteger(ticks) ? { pid, role, start: Number(start), ticks } : undefined;
};

/** The operator command is not trusted: accept only the sampler's counters, quota and fixed role vocabulary. */
export const parseCpuSnapshot = (text: string): CpuSnapshot => {
  let cores = 0;
  let cpuMax = 'unknown';
  let hostTicks: readonly number[] = [];
  const processes: ProcessTicks[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/u);
    const [head, value = '', period = ''] = fields;
    if (head === 'cores' && fields.length === 2 && isCounter(value)) {
      cores = Number(value);
    } else if (head === 'cpumax' && fields.length === 3 && isQuota(value, period)) {
      cpuMax = `${value} ${period}`;
    } else if (head === 'cpu' && fields.length === 9 && fields.slice(1).every(isCounter)) {
      hostTicks = fields.slice(1).map(Number);
    } else {
      const process = parseProcess(fields);
      if (process !== undefined) {
        processes.push(process);
      }
    }
  }
  return { cores, cpuMax, hostTicks, processes };
};

export interface SegmentCpu {
  /** Busy share of the host's CPU during the segment (not idle, not iowait), and the share stolen by the hypervisor. */
  readonly hostBusyPercent: number | null;
  readonly hostStealPercent: number | null;
  readonly label: string;
  readonly msPerRequestTotal: number;
  readonly phase: string;
  readonly processes: readonly { readonly msPerRequest: number; readonly pid: string; readonly role: ProcessRole }[];
  readonly requests: number;
  readonly window: number;
}

const percentOf = (part: number, whole: number) => (whole > 0 ? Math.round((1000 * part) / whole) / 10 : null);

/** CPU per request of each process between two snapshots of one segment; processes that did not run are left out. */
export const segmentCpu = (
  segment: { readonly label: string; readonly phase: string; readonly requests: number; readonly window: number },
  before: CpuSnapshot,
  after: CpuSnapshot,
): SegmentCpu | null => {
  if (before.processes.length === 0 || after.processes.length === 0) {
    return null;
  }
  // PID + kernel start tick identifies a process even when multiple replicas share a role or a PID is reused.
  const earlier = new Map(before.processes.map((process) => [process.pid, process]));
  const spent = after.processes.flatMap((process) => {
    const previous = earlier.get(process.pid);
    const ticks = process.ticks - (previous?.start === process.start ? previous.ticks : 0);
    return ticks > 0 ? [{ pid: process.pid, role: process.role, ticks }] : [];
  });
  const perRequest = (ticks: number) =>
    segment.requests === 0 ? 0 : Math.round((10 * ticks * TICK_MS) / segment.requests) / 10;
  const host =
    before.hostTicks.length === 0 ? [] : after.hostTicks.map((ticks, index) => ticks - (before.hostTicks[index] ?? 0));
  const hostTotal = host.reduce((sum, ticks) => sum + ticks, 0);
  return {
    hostBusyPercent: percentOf(hostTotal - (host[3] ?? 0) - (host[4] ?? 0), hostTotal),
    hostStealPercent: percentOf(host[7] ?? 0, hostTotal),
    label: segment.label,
    msPerRequestTotal: perRequest(spent.reduce((sum, { ticks }) => sum + ticks, 0)),
    phase: segment.phase,
    processes: spent
      .toSorted((left, right) => right.ticks - left.ticks)
      .slice(0, TOP_PROCESSES)
      .map(({ pid, role, ticks }) => ({ msPerRequest: perRequest(ticks), pid, role })),
    requests: segment.requests,
    window: segment.window,
  };
};

/** The app container's layout as one snapshot shows it: cores, quota, and how many processes serve each role. */
export const layoutOf = (snapshot: CpuSnapshot) => ({
  cores: snapshot.cores,
  cpuMax: snapshot.cpuMax,
  processes: Object.fromEntries(
    [...Map.groupBy(snapshot.processes, ({ role }) => role)]
      .flatMap(([role, members]) => (role === 'other' ? [] : [[role, members.length] as const]))
      .toSorted(([left], [right]) => left.localeCompare(right)),
  ),
});

/** Takes one snapshot with the operator's command; none when no command is configured or it fails. */
export const takeSnapshot = (command: Option.Option<string>) =>
  Option.match(command, {
    onNone: () => Effect.succeed(Option.none<CpuSnapshot>()),
    onSome: (shell) =>
      Effect.gen(function* snapshot() {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const text = yield* spawner.string(ChildProcess.make('sh', ['-c', shell]));
        const parsed = parseCpuSnapshot(text);
        return parsed.processes.length > 0 ? Option.some(parsed) : Option.none<CpuSnapshot>();
      }).pipe(Effect.orElseSucceed(() => Option.none<CpuSnapshot>())),
  });

const cell = (value: number | null) => (value === null ? '–' : String(value));

/** One row per segment: total app CPU per request, host busy and steal, and the busiest processes. */
export const cpuMarkdown = (segments: readonly SegmentCpu[]) =>
  segments.length === 0
    ? 'CPU per request: not sampled (no --cpu-snapshot command).'
    : [
        '### App CPU per request (ms, utime+stime per process / requests of the segment)',
        '',
        '| window | segment | requests | app total | host busy % | steal % | busiest processes |',
        '| ---: | --- | ---: | ---: | ---: | ---: | --- |',
        ...segments.map((segment) =>
          [
            '',
            String(segment.window + 1),
            segment.phase === 'mixed' ? 'mixed' : `${segment.label} alone`,
            String(segment.requests),
            String(segment.msPerRequestTotal),
            cell(segment.hostBusyPercent),
            cell(segment.hostStealPercent),
            segment.processes
              .slice(0, 6)
              .map(({ msPerRequest, pid, role }) => `${role} (${pid}) ${String(msPerRequest)}`)
              .join('; '),
            '',
          ]
            .join(' | ')
            .trim(),
        ),
      ].join('\n');
