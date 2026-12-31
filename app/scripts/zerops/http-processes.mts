/**
 * Split owners across at most two Node heaps. Each API bundle inlines workspace runtime and schema
 * code; duplicating the full set in both heaps cost nearly 2 GB private memory per process on STABLE, so
 * only the few units that an import and the shop both need run in both (COPIED_UNITS). Every other owner has
 * one listener, at copy zero. Every process has its own pool cap (`processPoolCap`).
 */
import os from 'node:os';

import { Effect, FileSystem, Option } from 'effect';

import { BULK_IMPORT_CONNECTIONS } from '../../packages/core-runtime/src/db/bulk-import-places.ts';
import { DATABASE_POOLS, privateLoginConnections } from '../../packages/core-runtime/src/db/pool-configuration.ts';
import type { DatabaseConnectionTopology } from '../../packages/core-runtime/src/db/pool-configuration.ts';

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

/**
 * The units both a bulk import and the shop use. With two owner processes each of them runs in both, and the calls are
 * told apart by the work they do, not by the unit: a customer's price read must not wait for a price import. STABLE,
 * 2026-12-31, 11 minutes of a product import: Pricing served 1,158 price writes and 23 reads for the shop, Market Catalog
 * 1,160 reads for those writes and 36 for the shop. Loading the five a second time took about 200 MB (measured locally).
 * Each names its module key, by which some of its background loops know their owner.
 */
const COPIED_UNITS: ReadonlyMap<string, string> = new Map([
  ['commerce-customer-context', 'commerce.customer-context'],
  ['commerce-market-catalog', 'commerce.market-catalog'],
  ['merchandise', 'demo.merchandise'],
  ['party-registry', 'party.registry'],
  ['pricing', 'commerce.pricing'],
]);
/**
 * The units a bulk import keeps busy and the shop does not call: in 8 hours of STABLE (2026-12-31) Catalog and Inventory
 * were called by imports and by staff alone. Staff wait beside the import there, and what these units call in turn stays
 * in the import's process.
 */
const IMPORT_UNIT_IDS: ReadonlySet<string> = new Set([
  'assortment',
  'catalog',
  'inventory',
  'price-group-catalog',
  'symmy-integration',
]);
/** The units shop pages wait for and no product, price or stock import calls. */
const SHOP_UNIT_IDS: ReadonlySet<string> = new Set(['content', 'storefront-registry', 'tax']);

/**
 * The copy of a copied unit that serves bulk imports and the calls of the units that run once beside it (a person's
 * Catalog page that reads a price, too). Every unit that runs once is its own copy 0.
 */
const IMPORT_COPY = 0;
/**
 * The copy that serves everything else: people, and the Outbox Worker's work that is no import (sign-in e-mails,
 * invitations, search). It holds the unit's shared port, so a caller that knows no copies reaches it, and runs its loops.
 */
const SHOP_COPY = 1;

/** The copy of an owner that serves a call from outside the owner processes. */
export const ownerCopyFor = (copied: boolean, importWork: boolean): number =>
  copied && !importWork ? SHOP_COPY : IMPORT_COPY;

/**
 * Which background loops process `replica` of a set runs: the import's owner process all but those of the copied units,
 * which run in the shop's; the shop's all of its own; of any other set the first process.
 */
export const backgroundWorkEnvironment = (role: keyof HttpProcesses, replica: number, ownerProcesses: number) => ({
  ONTOS_BACKGROUND_WORK: role === 'owners' || replica === 0 ? 'true' : 'false',
  ONTOS_BACKGROUND_WORK_ELSEWHERE:
    role === 'owners' && ownerProcesses > 1 && replica === IMPORT_COPY ? [...COPIED_UNITS].flat().join(',') : '',
});

/**
 * The units of the import's process and of the shop's. Every unit not named above is quiet and goes where fewer units
 * are, which keeps the two heaps about equal. One process serves them all, once.
 */
const ownerShards = (
  units: readonly HostedUnit[],
  count: number,
): readonly { readonly copy: number; readonly units: readonly HostedUnit[] }[] => {
  if (count === 1) {
    return [{ copy: IMPORT_COPY, units }];
  }
  const imports = new Set(units.filter(({ id }) => IMPORT_UNIT_IDS.has(id) || COPIED_UNITS.has(id)));
  const shop = new Set(units.filter(({ id }) => SHOP_UNIT_IDS.has(id) || COPIED_UNITS.has(id)));
  for (const unit of units) {
    if (!shop.has(unit) && !imports.has(unit)) {
      (shop.size <= imports.size ? shop : imports).add(unit);
    }
  }
  return [
    { copy: IMPORT_COPY, units: units.filter((unit) => imports.has(unit)) },
    { copy: SHOP_COPY, units: units.filter((unit) => shop.has(unit)) },
  ];
};

export interface OwnerPorts {
  /** The shared ports of the owners that run in both owner processes; none when one process serves every owner. */
  readonly copiedPorts: ReadonlySet<number>;
  readonly ownerPorts: ReadonlySet<number>;
}

export const ownerPortsOf = (units: readonly HostedUnit[], ownerProcesses: number): OwnerPorts => {
  const owners = units.filter(({ id }) => id !== SHELL_ID && !SEARCH_UNIT_IDS.has(id));
  const copied = ownerProcesses === 1 ? [] : owners.filter(({ id }) => COPIED_UNITS.has(id));
  return {
    copiedPorts: new Set(copied.map(({ port }) => port)),
    ownerPorts: new Set(owners.map(({ port }) => port)),
  };
};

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
  /** Its place in its set. The shop's owner process is 1: it serves copy 1 of the units both owner processes run. */
  readonly replica: number;
  readonly role: keyof HttpProcesses;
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
  return [
    ...group(
      'shell',
      units.filter(({ id }) => id === SHELL_ID),
    ),
    ...group(
      'search',
      units.filter(({ id }) => SEARCH_UNIT_IDS.has(id)),
    ),
    ...ownerShards(owners, counts.owners)
      .filter(({ units: entries }) => entries.length > 0)
      .map(({ copy, units: entries }) => ({ replica: copy, role: 'owners' as const, units: entries })),
  ];
};

/**
 * The connections one process may hold under the shared runtime login; every other login has its own small pool
 * (`privateLoginConnections`). Two releases overlap at every deployment, and both must fit the server
 * (`overlappingReleases`).
 *
 * - The import's copy: at most `BULK_IMPORT_CONNECTIONS` import writes hold a connection of a pool, and each may need
 *   one for a read in another unit of its process and one for a call of its own. Pages of staff share the rest.
 * - Storefront search, half the cap, held at most 4 at once in 25 hours of STABLE (2026-12-31), the Outbox Worker 12,
 *   the Shell all of its 20.
 */
const POOL_CAPS = { importCopy: 3 * BULK_IMPORT_CONNECTIONS, outbox: 12 };

/** The pool cap of a process, from the container's cap; never above it, never below one connection. */
export const processPoolCap = (
  containerCap: number,
  process: Pick<UnitProcess, 'replica' | 'role'> | 'outbox',
  ownerProcesses: number,
): number => {
  const half = Math.max(1, Math.floor(containerCap / 2));
  if (process === 'outbox') {
    return Math.min(containerCap, POOL_CAPS.outbox);
  }
  if (process.role === 'search') {
    return half;
  }
  if (process.role === 'shell' || ownerProcesses === 1) {
    return containerCap;
  }
  return process.replica === IMPORT_COPY ? Math.min(half, POOL_CAPS.importCopy) : half;
};

/** The units with a login of their own beside the shared runtime one: the Shell's gateway issuer and two owners. */
const PRIVATE_LOGIN_UNITS: ReadonlySet<string> = new Set([SHELL_ID, 'assortment', 'party-registry']);
/** SpiceDB's datastore pools, 8 to read and 4 to write (scripts/run-zerops-spicedb.sh). */
const SPICEDB_CONNECTIONS = 12;

const poolOf = (name: string, maxConnections: number) => ({ ...DATABASE_POOLS.ownerRequest, maxConnections, name });

/** The Shell's one connection that listens for committed changes (api/live-changes/listener.ts), outside every pool. */
const LISTENING_CONNECTIONS = 1;

/** One process of both releases: its runtime pool, and one for each login of its own. */
const inBothReleases = (name: string, cap: number, privateLogins: number) => ({
  containers: 2,
  name,
  pools: [
    poolOf('runtime', cap),
    ...Array.from({ length: privateLogins }, () => poolOf('private', privateLoginConnections(cap))),
  ],
});

/** What the serving release, the one that replaces it and SpiceDB may open at once, from this release's own caps. */
export const overlappingReleases = (
  plan: readonly UnitProcess[],
  containerCap: number,
  ownerProcesses: number,
  reservedConnections: number,
): DatabaseConnectionTopology => ({
  auxiliaryConnections: SPICEDB_CONNECTIONS,
  hosts: [
    ...plan.map((hosted) =>
      inBothReleases(
        `${hosted.role}-${String(hosted.replica)}`,
        processPoolCap(containerCap, hosted, ownerProcesses),
        hosted.units.filter(({ id }) => PRIVATE_LOGIN_UNITS.has(id)).length,
      ),
    ),
    // With the login of the Party worker.
    inBothReleases('outbox', processPoolCap(containerCap, 'outbox', ownerProcesses), 1),
    { containers: 2, name: 'live-changes', pools: [poolOf('listen', LISTENING_CONNECTIONS)] },
    // Each release's host under its two logins. The commands of a boot run before the new release serves anybody, in the
    // place of connections its processes do not use yet.
    { containers: 2, name: 'host', pools: [DATABASE_POOLS.operator, DATABASE_POOLS.operator] },
  ],
  name: 'two overlapping releases',
  reservedConnections,
});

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

/** Which copy of the unit of `port` process `replica` of its set serves: an owner that runs once has only copy 0. */
export const servedCopy = ({ copiedPorts, ownerPorts }: OwnerPorts, port: number, replica: number): number =>
  ownerPorts.has(port) && !copiedPorts.has(port) ? IMPORT_COPY : replica;

/**
 * The ports process `replica` listens on for the unit of `port`: the shared one and its own. The import's copy of an owner
 * leaves the shared port to the shop's, so only a call routed as import work reaches it.
 */
export const listenedPorts = (
  owners: OwnerPorts,
  port: number,
  replica: number,
  portOffset = 0,
): readonly [number, ...number[]] => {
  const own = processPort(port, servedCopy(owners, port, replica)) + portOffset;
  return owners.copiedPorts.has(port) && replica === IMPORT_COPY ? [own] : [port + portOffset, own];
};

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
