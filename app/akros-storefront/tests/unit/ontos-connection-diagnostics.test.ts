import { channel } from "node:diagnostics_channel";
import { getDefaultResultOrder } from "node:dns";
import {
  Socket,
  getDefaultAutoSelectFamily,
  getDefaultAutoSelectFamilyAttemptTimeout,
} from "node:net";
import { expect, it, rstest } from "@rstest/core";
import type { ConnectionDiagnosticEvent } from "@/ontos/connection-diagnostics";
import { observeShellConnections } from "@/ontos/connection-diagnostics";

// Allow only transport counters and runtime metadata, including in nested records.
const expectSafeEvents = (
  calls: readonly (readonly [ConnectionDiagnosticEvent])[],
  family: 4 | 6,
) => {
  expect(calls).toEqual([
    [
      {
        attemptTimeoutMs: getDefaultAutoSelectFamilyAttemptTimeout(),
        autoSelectFamily: getDefaultAutoSelectFamily(),
        dnsOrder: getDefaultResultOrder(),
        event: "storefront.connection.defaults",
        node: process.versions.node,
        targetConfigured: true,
        undici: process.versions.undici,
      },
    ],
    [
      {
        aggregateErrors: expect.any(Number),
        attemptFailures: expect.any(Number),
        attempts4: expect.any(Number),
        attempts6: expect.any(Number),
        attemptTimeouts: expect.any(Number),
        beforeConnect: expect.any(Number),
        childCodes: family === 4 ? {} : { ETIMEDOUT: 1, other: 15 },
        childCodesOmitted: expect.any(Number),
        closedBeforeConnect: expect.any(Number),
        connected: expect.any(Number),
        connectError: expect.any(Number),
        errorCodes: family === 4 ? { ECONNREFUSED: 1 } : { UND_ERR_CONNECT_TIMEOUT: 2 },
        event: "storefront.connection.window",
        lastFailedDial: {
          attempts: 1,
          closedMs: expect.any(Number),
          firstAttemptMs: expect.any(Number),
          lastFamily: family,
          lookup4: Number(family === 4),
          lookup6: Number(family === 6),
          lookupMs: expect.any(Number),
        },
        maxAttemptFailureMs: expect.any(Number),
        maxAttemptTimeoutMs: expect.any(Number),
        maxLookupMs: expect.any(Number),
        maxTcpConnectMs: expect.any(Number),
        resolvedSockets: expect.any(Number),
        socketSamplingLimited: false,
        tcpConnected: expect.any(Number),
        timeoutsWithNestedAggregate: expect.any(Number),
        windowMs: expect.any(Number),
      },
    ],
  ]);
};

it("counts Shell dials and refusals without touching the response or rejection", async () => {
  const hostname = "private.invalid";
  const params = { hostname, port: "", protocol: "https:" };
  const emit = rstest.fn<(event: ConnectionDiagnosticEvent) => void>();
  const stop = observeShellConnections(`https://${hostname}`, emit);
  const response = new Response("private payload");
  const refusal = Object.assign(new Error("private rejection"), { code: "ECONNREFUSED" });
  const sockets = [new Socket(), new Socket()];
  const publication = { connectParams: params, error: refusal };
  try {
    for (const [index, socket] of sockets.entries()) {
      channel("undici:client:beforeConnect").publish({ connectParams: params });
      channel("net.client.socket").publish({ socket });
      socket.emit("lookup", null, "private address", 4, hostname);
      socket.emit("connectionAttempt", "private address", 443, 4);
      if (index === 0) {
        socket.emit("connect");
        channel("undici:client:connected").publish({ connectParams: params, response });
      } else {
        socket.emit("connectionAttemptFailed", "private address", 443, 4, refusal);
        socket.emit("close", true);
        channel("undici:client:connectError").publish(publication);
      }
    }
    expect(publication.error).toBe(refusal);
    expect(publication.error.code).toBe("ECONNREFUSED");
    expect(response.bodyUsed).toBe(false);
  } finally {
    stop();
    for (const socket of sockets) {
      socket.destroy();
    }
  }
  expect(emit.mock.calls[1]?.[0]).toMatchObject({
    attemptFailures: 1,
    attempts4: 2,
    beforeConnect: 2,
    closedBeforeConnect: 1,
    connected: 1,
    connectError: 1,
    errorCodes: { ECONNREFUSED: 1 },
    resolvedSockets: 2,
    tcpConnected: 1,
  });
  expectSafeEvents(emit.mock.calls, 4);
});

it("keeps origin counts independent of socket samples, bounds output, and releases listeners", () => {
  const secret = "never-print-me.invalid";
  const emit = rstest.fn<(event: ConnectionDiagnosticEvent) => void>();
  const stop = observeShellConnections(`https://${secret}:3000/secret`, emit);
  const socket = new Socket();
  const wrongPort = new Socket();
  const wrongHost = new Socket();
  const before = channel("undici:client:beforeConnect");
  const failed = channel("undici:client:connectError");
  const params = { hostname: secret, port: "3000", protocol: "https:" };
  const child = (code: string) => Object.assign(new Error(secret), { code });
  const children = [child("ETIMEDOUT"), ...Array.from({ length: 19 }, () => child(secret))];
  const aggregate = new AggregateError(children, secret);
  Object.defineProperty(aggregate.errors, 16, {
    get() {
      throw new Error("must not inspect omitted children");
    },
  });
  try {
    for (const [s, host, port] of [
      [socket, secret, 3000],
      [wrongPort, secret, 3001],
      [wrongHost, "other", 3000],
    ] as const) {
      channel("net.client.socket").publish({ socket: s });
      s.emit("lookup", null, "private address", 6, host);
      s.emit("connectionAttempt", "private address", port, 6);
      s.emit("connectionAttemptTimeout", "private address", port, 6);
    }
    socket.emit("close", true);
    before.publish({ connectParams: { ...params, port: "3001" } });
    failed.publish({ connectParams: { ...params, hostname: "other" }, error: child(secret) });
    for (let i = 0; i < 50; i += 1) {
      before.publish({ connectParams: { ...params } });
    }
    failed.publish({
      connectParams: { ...params },
      error: Object.assign(child("UND_ERR_CONNECT_TIMEOUT"), {
        cause: aggregate,
      }),
    });
    failed.publish({ connectParams: params, error: child("UND_ERR_CONNECT_TIMEOUT") });
    expect(emit).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    stop();
  }
  before.publish({ connectParams: params });
  for (const s of [socket, wrongHost, wrongPort]) {
    for (const event of [
      "lookup",
      "connectionAttempt",
      "connectionAttemptTimeout",
      "connectionAttemptFailed",
      "connect",
      "close",
    ]) {
      expect(s.listenerCount(event)).toBe(0);
    }
    s.destroy();
  }
  expect(emit).toHaveBeenCalledTimes(2);
  expect(emit.mock.calls[1]?.[0]).toMatchObject({
    aggregateErrors: 1,
    attempts6: 1,
    attemptTimeouts: 1,
    beforeConnect: 50,
    childCodes: { ETIMEDOUT: 1, other: 15 },
    childCodesOmitted: 4,
    closedBeforeConnect: 1,
    connectError: 2,
    errorCodes: { UND_ERR_CONNECT_TIMEOUT: 2 },
    lastFailedDial: {
      attempts: 1,
      closedMs: expect.any(Number),
      lastFamily: 6,
      lookup4: 0,
      lookup6: 1,
    },
    resolvedSockets: 1,
    timeoutsWithNestedAggregate: 1,
  });
  expectSafeEvents(emit.mock.calls, 6);
});

it("ignores malformed diagnostics and isolates a failing log sink", () => {
  let writes = 0;
  const stop = observeShellConnections("https://fixture.invalid", () => {
    writes += 1;
    throw new Error("private");
  });
  try {
    channel("undici:client:beforeConnect").publish({
      get connectParams() {
        throw new Error("private");
      },
    });
    for (const message of [
      null,
      "private",
      { connectParams: null },
      { connectParams: { port: 443 } },
    ]) {
      channel("undici:client:beforeConnect").publish(message);
      channel("net.client.socket").publish(message);
    }
    channel("undici:client:beforeConnect").publish({
      connectParams: { hostname: "fixture.invalid", port: "", protocol: "https:" },
      get error() {
        throw new Error("must not read connect errors before a dial fails");
      },
    });
  } finally {
    stop();
  }
  expect(writes).toBe(2);
});

it("keeps sampling connections after synchronously rejected dials fill the registry", () => {
  const hostname = "fixture.invalid";
  const params = { hostname, port: "", protocol: "https:" };
  const emit = rstest.fn<(event: ConnectionDiagnosticEvent) => void>();
  const stop = observeShellConnections(`https://${hostname}`, emit);
  const rejected = Array.from({ length: 256 }, () => new Socket());
  const socket = new Socket();
  try {
    for (const rejectedSocket of rejected) {
      expect(() => rejectedSocket.connect({ host: "localhost", port: -1 })).toThrow(RangeError);
    }
    channel("undici:client:beforeConnect").publish({ connectParams: params });
    channel("net.client.socket").publish({ socket });
    socket.emit("lookup", null, "private address", 6, hostname);
    socket.emit("connectionAttempt", "private address", 443, 6);
    socket.emit("connect");
    channel("undici:client:connected").publish({ connectParams: params });
  } finally {
    stop();
    for (const rejectedSocket of rejected) {
      rejectedSocket.destroy();
    }
    socket.destroy();
  }
  expect(emit.mock.calls[1]?.[0]).toMatchObject({
    connected: 1,
    resolvedSockets: 1,
    socketSamplingLimited: true,
  });
  for (const rejectedSocket of rejected) {
    expect(rejectedSocket.listenerCount("lookup")).toBe(0);
    expect(rejectedSocket.listenerCount("close")).toBe(0);
  }
});

it("flushes one active window, not idle windows, and removes pending lookup listeners on stop", () => {
  rstest.useFakeTimers();
  const emit = rstest.fn<(event: ConnectionDiagnosticEvent) => void>();
  const stop = observeShellConnections("https://fixture.invalid", emit);
  const pending = new Socket();
  try {
    channel("net.client.socket").publish({ socket: pending });
    expect(pending.listenerCount("lookup")).toBe(1);
    for (let i = 0; i < 100; i += 1) {
      channel("undici:client:beforeConnect").publish({
        connectParams: { hostname: "fixture.invalid", port: "", protocol: "https:" },
      });
    }
    rstest.advanceTimersByTime(30_000);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ event: "storefront.connection.defaults" });
    expect(emit.mock.calls[1]?.[0]).toMatchObject({ beforeConnect: 100, resolvedSockets: 0 });
  } finally {
    stop();
    pending.destroy();
    rstest.useRealTimers();
  }
  expect(pending.listenerCount("lookup")).toBe(0);
});
