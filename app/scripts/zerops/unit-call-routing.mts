/**
 * Where a unit process sends its loopback calls to the units of this host (http-processes.mts, "Load across the
 * processes of a set"). Every such call of a unit process goes through Node's process-global undici dispatcher (`fetch`,
 * the Shell's module API relay); this file installs it.
 *
 * - An owner or storefront search process calls the units it serves itself on its own ports, so the request the host
 *   gave it stays in it; its calls to the Shell (mints, the module API relay a storefront search goes through) go to the
 *   Shell processes in turn, and its calls to the storefront search set to that set's processes in turn.
 * - A Shell or storefront search process sends a call to an owner that runs twice to the shop's copy, unless the call
 *   is import work (`isImportWork`), and a call to any other owner to its one process.
 * - The Outbox Worker calls the shared ports, which the shop's copies hold; its import work goes to the import's copies.
 *
 * Any other origin passes unchanged.
 */
import { Agent, setGlobalDispatcher } from '@effect/platform-node/Undici';
import type { Dispatcher } from '@effect/platform-node/Undici';
import { Array as EffectArray, Config, Effect, Option, Schema } from 'effect';

import { BULK_IMPORT_WORKLOADS } from '../../packages/core-runtime/src/actions/bulk-import-queue.ts';
import { WorkloadKeySchema } from '../../packages/core-runtime/src/auth/registered-gateway-workload-keys.ts';

import { ownerCopyFor, processPort, servedCopy } from './http-processes.mts';
import type { OwnerPorts } from './http-processes.mts';

/** The loopback port of an `http://127.0.0.1:<port>` origin, none for any other origin. */
export const loopbackPortOf = (origin: Dispatcher.DispatchOptions['origin']): number | undefined => {
  if (origin === undefined) {
    return undefined;
  }
  const url = new URL(origin);
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '' ? Number(url.port) : undefined;
};

/** What the route of a call depends on beside its port. */
export type UnitCall = Pick<Dispatcher.DispatchOptions, 'headers' | 'path'>;

/** The owner calls with which the Shell takes in an import of Symmy. Its caller is the company's own API key. */
const IMPORT_INTAKE = [
  '/merchandise/actions/import-source-catalog',
  '/reads/customer-group-definition-source',
  '/reads/customer-profile-source',
  '/reads/customer-profile-source-parties',
  '/reads/source-party-search',
];

const isFlatHeaders = Schema.is(Schema.Array(Schema.String));

/** The `authorization` header in any of the shapes a dispatcher takes headers in. */
const authorizationOf = (headers: UnitCall['headers']): Option.Option<string> => {
  if (headers === undefined || headers === null) {
    return Option.none();
  }
  const pairs = isFlatHeaders(headers) ? EffectArray.chunksOf(headers, 2) : Object.entries(headers);
  const entries: readonly (readonly unknown[])[] =
    !isFlatHeaders(headers) && Symbol.iterator in headers ? [...headers] : pairs;
  return EffectArray.findFirst(entries, ([name]) => String(name).toLowerCase() === 'authorization').pipe(
    Option.flatMap(([, value]) => Schema.decodeUnknownOption(Schema.String)(value)),
  );
};

const WorkloadClaimsSchema = Schema.fromJsonString(
  Schema.Struct({ workload: Schema.Struct({ workloadKey: WorkloadKeySchema }) }),
);

/**
 * Whether a call is work of a bulk import: made as one of the workloads that queue as imports in Core
 * (`BULK_IMPORT_WORKLOADS`), or taking one in. The assertion is read, not verified: this only chooses between two copies
 * of the same owner, and the one that is chosen verifies it.
 */
export const isImportWork = ({ headers, path }: UnitCall): boolean => {
  const [pathname = path] = path.split('?');
  if (IMPORT_INTAKE.some((call) => pathname.endsWith(call))) {
    return true;
  }
  return authorizationOf(headers).pipe(
    Option.flatMap((authorization) => Option.fromUndefinedOr(authorization.split('.')[1])),
    Option.flatMap((claims) =>
      Schema.decodeUnknownOption(WorkloadClaimsSchema)(Buffer.from(claims, 'base64url').toString()),
    ),
    Option.exists(({ workload }) => BULK_IMPORT_WORKLOADS.has(workload.workloadKey)),
  );
};

/** The port a call to a shared loopback port goes to instead; the same port when it is not a unit's. */
export type UnitCallRoute = (sharedPort: number, call: UnitCall) => number;

/** One process of a set after another, on each one's own port. */
const inTurn = (processes: number) => {
  let turn = 0;
  return (sharedPort: number) => {
    const replica = turn;
    turn = (turn + 1) % processes;
    return processPort(sharedPort, replica);
  };
};

export interface UnitCallLayout extends OwnerPorts {
  /** The ports of the units this process serves; a call to one of them stays in this process. */
  readonly ownPorts: ReadonlySet<number>;
  /** This process's replica when it is an owner or storefront search process; none in a Shell process. */
  readonly ownProcess: number | null;
  /** A test lane's disjoint port block; production leaves it unset. */
  readonly portOffset?: number;
  /** The ports of the storefront search set (http-processes.mts `SEARCH_UNIT_IDS`), served by its own processes. */
  readonly searchPorts: ReadonlySet<number>;
  readonly searchProcesses: number;
  readonly shellPort: number;
  readonly shellProcesses: number;
}

/** The route of every unit call of one process (see above). */
export const unitCallRoute = (layout: UnitCallLayout): UnitCallRoute => {
  const search = inTurn(layout.searchProcesses);
  const shells = inTurn(layout.shellProcesses);
  const offset = layout.portOffset ?? 0;
  const inLane = (port: number) => port + offset;
  return (sharedPort, call) => {
    if (sharedPort === layout.shellPort) {
      return inLane(shells(sharedPort));
    }
    if (layout.ownProcess !== null && layout.ownPorts.has(sharedPort)) {
      return inLane(processPort(sharedPort, servedCopy(layout, sharedPort, layout.ownProcess)));
    }
    if (layout.searchPorts.has(sharedPort)) {
      return inLane(search(sharedPort));
    }
    return layout.ownerPorts.has(sharedPort)
      ? inLane(processPort(sharedPort, ownerCopyFor(layout.copiedPorts.has(sharedPort), isImportWork(call))))
      : sharedPort;
  };
};

/** The dispatch of this process: a call to a unit's shared loopback port takes `route`; every other call passes. */
export const routingUnitCalls =
  (route: UnitCallRoute) =>
  (dispatch: Dispatcher.Dispatch): Dispatcher.Dispatch =>
  (options, handler) => {
    const port = loopbackPortOf(options.origin);
    const routed = port === undefined ? port : route(port, options);
    return routed === undefined || routed === port
      ? dispatch(options, handler)
      : dispatch({ ...options, origin: `http://127.0.0.1:${String(routed)}` }, handler);
  };

/** Installs the routing as this process's global dispatcher, before any unit loads. */
export const installUnitCallRouting = (layout: UnitCallLayout): void => {
  setGlobalDispatcher(new Agent().compose(routingUnitCalls(unitCallRoute(layout))));
};

/** The Outbox Worker's route: its import work goes to the import's copy of an owner, every other call to the port it names. */
export const outboxCallRoute =
  (copiedPorts: ReadonlySet<number>): UnitCallRoute =>
  (sharedPort, call) =>
    copiedPorts.has(sharedPort) && isImportWork(call) ? processPort(sharedPort, ownerCopyFor(true, true)) : sharedPort;

/** The shared ports of the owners that run twice, as the app host tells the Outbox Worker; none on any other host. */
const CopiedPortsConfig = Config.String('ONTOS_COPIED_OWNER_PORTS').pipe(Config.withDefault(''));

/** Installs the Outbox Worker's route as its process's global dispatcher, before any worker runs. */
export const installOutboxCallRouting = CopiedPortsConfig.pipe(
  Effect.map((ports) =>
    ports
      .split(',')
      .filter((port) => port !== '')
      .map(Number),
  ),
  Effect.flatMap((ports) =>
    ports.length === 0
      ? Effect.void
      : Effect.sync(() => {
          setGlobalDispatcher(new Agent().compose(routingUnitCalls(outboxCallRoute(new Set(ports)))));
        }),
  ),
);
