import { channel } from "node:diagnostics_channel";
import type { ChannelListener } from "node:diagnostics_channel";
import { getDefaultResultOrder } from "node:dns";
import {
  getDefaultAutoSelectFamily,
  getDefaultAutoSelectFamilyAttemptTimeout,
  Socket,
} from "node:net";
import type { SocketEventMap } from "node:net";
import { stdout } from "node:process";
import { Option, Predicate, Schema } from "effect";
import { flow } from "effect/Function";

const codes = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "ENOTFOUND",
  "EAI_AGAIN",
]);
const isSocketMessage = Schema.is(Schema.Struct({ socket: Schema.instanceOf(Socket) }));
const isConnectParams = Schema.is(
  Schema.Struct({
    hostname: Schema.String,
    port: Schema.String,
    protocol: Schema.String,
  }),
);
const hasCause = Schema.is(Schema.Struct({ cause: Schema.Unknown }));
const isAggregateError = Schema.is(Schema.instanceOf(AggregateError));
const code = flow(
  Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String })),
  Option.map(({ code: value }) => (codes.has(value) ? value : "other")),
  Option.getOrElse(() => "other"),
);
const counts = (): Record<string, number> => ({});
interface FailedDial {
  attempts: number;
  closedMs: number;
  firstAttemptMs: number;
  lastFamily: 0 | 4 | 6;
  lookup4: number;
  lookup6: number;
  lookupMs: number;
}
const counters = () => ({
  aggregateErrors: 0,
  attemptFailures: 0,
  attempts4: 0,
  attempts6: 0,
  attemptTimeouts: 0,
  beforeConnect: 0,
  childCodes: counts(),
  childCodesOmitted: 0,
  closedBeforeConnect: 0,
  connected: 0,
  connectError: 0,
  errorCodes: counts(),
  maxAttemptFailureMs: 0,
  maxAttemptTimeoutMs: 0,
  maxLookupMs: 0,
  maxTcpConnectMs: 0,
  resolvedSockets: 0,
  tcpConnected: 0,
  timeoutsWithNestedAggregate: 0,
});
const origin = (value: string | undefined) => {
  const url = value === undefined || value === "" ? null : URL.parse(value);
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return null;
  }
  const defaultPort = url.protocol === "http:" ? 80 : 443;
  return {
    hostname: url.hostname.replaceAll(/^\[|\]$/gu, ""),
    port: Number(url.port === "" ? defaultPort : url.port),
    protocol: url.protocol,
    urlPort: url.port,
  };
};

interface ConnectionDefaults {
  attemptTimeoutMs: number;
  autoSelectFamily: boolean;
  dnsOrder: string;
  event: "storefront.connection.defaults";
  node: string;
  targetConfigured: boolean;
  undici: string | undefined;
}
type ConnectionCounters = ReturnType<typeof counters> & { lastFailedDial?: FailedDial };
export type ConnectionDiagnosticEvent =
  | ConnectionDefaults
  | (ConnectionCounters & {
      event: "storefront.connection.window";
      socketSamplingLimited: boolean;
      windowMs: number;
    });

/** The two populations are independent: Undici publishes by origin; net reveals a dial's host at lookup and port at attempt. */
export const observeShellConnections = (
  shellUrl: string | undefined,
  emit: (event: ConnectionDiagnosticEvent) => void = (event) => {
    stdout.write(`${JSON.stringify(event)}\n`);
  },
) => {
  const target = origin(shellUrl);
  const write = (event: ConnectionDiagnosticEvent) => {
    try {
      emit(event);
    } catch {
      /* Diagnostics must not interrupt the transport. */
    }
  };
  write({
    attemptTimeoutMs: getDefaultAutoSelectFamilyAttemptTimeout(),
    autoSelectFamily: getDefaultAutoSelectFamily(),
    dnsOrder: getDefaultResultOrder(),
    event: "storefront.connection.defaults",
    node: process.versions.node,
    targetConfigured: target !== null,
    undici: process.versions.undici,
  });
  if (target === null) {
    return () => {
      /* No subscriptions were installed. */
    };
  }

  let current: ConnectionCounters | null = null;
  let socketSamplingLimited = false;
  const activity = (): ConnectionCounters => (current ??= counters());
  let since = performance.now();
  const flush = () => {
    const now = performance.now();
    if (current !== null) {
      write({
        event: "storefront.connection.window",
        windowMs: Math.round(now - since),
        ...current,
        lastFailedDial: current.lastFailedDial,
        socketSamplingLimited,
      });
    }
    current = null;
    socketSamplingLimited = false;
    since = now;
  };
  const pending = new Set<() => void>();
  const watchSocket = (socket: Socket) => {
    if (pending.size >= 256) {
      socketSamplingLimited = true;
      // A synchronous connect rejection need not emit close. Keep the bounded
      // sample rolling instead of letting abandoned dials starve every new one.
      pending.values().next().value?.();
    }
    const start = performance.now();
    const age = () => Math.round(performance.now() - start);
    let lookupMs: number | undefined;
    let lookup4 = 0;
    let lookup6 = 0;
    let attempts = 0;
    let firstAttemptMs = 0;
    let lastFamily: 0 | 4 | 6 = 0;
    const listeners = {
      attempt: (...[_address, port, family]: SocketEventMap["connectionAttempt"]) => {
        if (port !== target.port || lookupMs === undefined) {
          listeners.remove();
          return;
        }
        const window = activity();
        attempts += 1;
        if (attempts === 1) {
          firstAttemptMs = age();
          window.resolvedSockets += 1;
          window.maxLookupMs = Math.max(window.maxLookupMs, lookupMs);
        }
        lastFamily = family === 4 || family === 6 ? family : 0;
        if (family === 4) {
          window.attempts4 += 1;
        }
        if (family === 6) {
          window.attempts6 += 1;
        }
      },
      closed: () => {
        if (lookupMs !== undefined && attempts > 0) {
          const window = activity();
          window.closedBeforeConnect += 1;
          window.lastFailedDial = {
            attempts,
            closedMs: age(),
            firstAttemptMs,
            lastFamily,
            lookup4,
            lookup6,
            lookupMs,
          };
        }
        listeners.remove();
      },
      connected: () => {
        if (attempts) {
          const window = activity();
          window.tcpConnected += 1;
          window.maxTcpConnectMs = Math.max(window.maxTcpConnectMs, age());
        }
        listeners.remove();
      },
      failed: () => {
        if (!attempts) {
          return;
        }
        const window = activity();
        window.attemptFailures += 1;
        window.maxAttemptFailureMs = Math.max(window.maxAttemptFailureMs, age());
      },
      lookup: (...[error, _address, family, hostname]: SocketEventMap["lookup"]) => {
        if (hostname !== target.hostname || error) {
          listeners.remove();
          return;
        }
        lookupMs ??= age();
        if (family === 4) {
          lookup4 += 1;
        }
        if (family === 6) {
          lookup6 += 1;
        }
      },
      remove: () => {
        socket
          .off("lookup", listeners.lookup)
          .off("connectionAttempt", listeners.attempt)
          .off("connectionAttemptTimeout", listeners.timeout)
          .off("connectionAttemptFailed", listeners.failed)
          .off("connect", listeners.connected)
          .off("close", listeners.closed);
        pending.delete(listeners.remove);
      },
      timeout: () => {
        if (!attempts) {
          return;
        }
        const window = activity();
        window.attemptTimeouts += 1;
        window.maxAttemptTimeoutMs = Math.max(window.maxAttemptTimeoutMs, age());
      },
    };
    pending.add(listeners.remove);
    socket
      .on("lookup", listeners.lookup)
      .on("connectionAttempt", listeners.attempt)
      .on("connectionAttemptTimeout", listeners.timeout)
      .on("connectionAttemptFailed", listeners.failed)
      .on("connect", listeners.connected)
      .on("close", listeners.closed);
  };
  const subscriptions = [
    "undici:client:beforeConnect",
    "undici:client:connected",
    "undici:client:connectError",
    "net.client.socket",
  ].map((name) => {
    const source = channel(name);
    const receive: ChannelListener = (message) => {
      try {
        if (name === "net.client.socket") {
          if (isSocketMessage(message)) {
            watchSocket(message.socket);
          }
          return;
        }
        if (!Predicate.isObject(message)) {
          return;
        }
        const params = message.connectParams;
        if (
          !isConnectParams(params) ||
          params.protocol !== target.protocol ||
          params.hostname !== target.hostname ||
          params.port !== target.urlPort
        ) {
          return;
        }
        const window = activity();
        if (name === "undici:client:beforeConnect") {
          window.beforeConnect += 1;
          return;
        }
        if (name === "undici:client:connected") {
          window.connected += 1;
          return;
        }
        window.connectError += 1;
        const { error } = message;
        const key = code(error);
        window.errorCodes[key] = (window.errorCodes[key] ?? 0) + 1;
        const aggregate = hasCause(error) && isAggregateError(error.cause) ? error.cause : error;
        if (!isAggregateError(aggregate)) {
          return;
        }
        window.aggregateErrors += 1;
        if (key === "UND_ERR_CONNECT_TIMEOUT" && aggregate !== error) {
          window.timeoutsWithNestedAggregate += 1;
        }
        const children: unknown = aggregate.errors;
        if (!Array.isArray(children)) {
          return;
        }
        window.childCodesOmitted += Math.max(0, children.length - 16);
        for (let i = 0; i < Math.min(children.length, 16); i += 1) {
          const childKey = code(children[i]);
          window.childCodes[childKey] = (window.childCodes[childKey] ?? 0) + 1;
        }
      } catch {
        /* Ignore malformed publications; never serialize or rethrow native data. */
      }
    };
    source.subscribe(receive);
    return () => source.unsubscribe(receive);
  });
  const interval = setInterval(flush, 10_000).unref();
  return () => {
    clearInterval(interval);
    for (const unsubscribe of subscriptions) {
      unsubscribe();
    }
    for (const remove of pending) {
      remove();
    }
    flush();
  };
};
