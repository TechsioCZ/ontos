import "server-only";
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { ChannelListener } from "node:diagnostics_channel";
import { IncomingMessage, ServerResponse } from "node:http";
import { stdout } from "node:process";
import { Function as Fn, Option, Predicate, Schema } from "effect";
import { Headers as HttpHeaders, HttpTraceContext } from "effect/http";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { isDetached } from "./detached";
import { isWarmUpVisit, timingWindowMs } from "./shopper-requests";

/**
 * The trace identifier of a valid W3C `traceparent`. Nothing else the caller sent travels on: no `tracestate`, baggage,
 * parent or sampling flag.
 */
export const traceIdOf = (traceparent: string | null): string | undefined =>
  Option.getOrUndefined(
    HttpTraceContext.w3c(HttpHeaders.fromRecordUnsafe({ traceparent: traceparent ?? "" })),
  )?.traceId;

/**
 * The trace of the request this work belongs to. Detached work (a shared answer, its renewal) belongs to no request.
 * Next's request store is read instead of `headers()`, which would make a static page dynamic; a prerender has none.
 */
export const requestTraceId = (): string | undefined => {
  const unit = workUnitAsyncStorage.getStore();
  return isDetached() || unit?.type !== "request"
    ? undefined
    : traceIdOf(unit.headers.get("traceparent"));
};

/**
 * The `traceparent` of one upstream call. The storefront decides the sampling: always sampled, as the edge samples a
 * request that names no trace, so a visitor can neither hide a request nor change how others are sampled.
 */
export const upstreamTraceparent = (traceId: string): string =>
  `00-${traceId}-${randomBytes(8).toString("hex")}-01`;

type IngressRoute = "product-variants" | "quote";
/** What a route can be busy with. `quote` is the whole check; quote.ts tells its parts apart. */
type IngressPhase =
  | "admission"
  | "body"
  | "encoding"
  | "price"
  | "projection"
  | "quote"
  | "read"
  | "validation";
type IngressSurface =
  | "api"
  | "checkout"
  | "html"
  | "product-variants"
  | "quote"
  | "rsc"
  | "rsc-prefetch";
const cacheStates = ["HIT", "MISS", "REVALIDATED", "STALE"] as const;
type CacheState = (typeof cacheStates)[number] | "none";

/**
 * Fixed names, numbers and the trace identifier the owner calls carry too. Never an address, a header, a payload or an
 * error's text. All times are milliseconds from the record's own start, except `startedAt` (UTC).
 */
export type IngressEvent =
  | {
      /** When the caller was seen to leave, or the request was otherwise aborted. */
      abortedMs: number | null;
      event: "storefront.ingress.route";
      phases: Partial<Record<IngressPhase, number>>;
      route: IngressRoute;
      startedAt: number;
      status: number;
      /** The phase a refusal or a failure ended. */
      stoppedIn: IngressPhase | null;
      totalMs: number;
      traceId: string | null;
    }
  | {
      /** The whole request body had been read. Null without a body to wait for, or when it never ended. */
      bodyReadMs: number | null;
      cache: CacheState;
      closedMs: number;
      event: "storefront.ingress.http";
      /** The last byte was handed to the operating system. It does not say that the caller received it. */
      handedOffMs: number | null;
      outcome: "aborted" | "finished";
      startedAt: number;
      /** Null when the connection closed before any header was sent. */
      status: number | null;
      surface: IngressSurface;
      traceId: string | null;
      warmUp: boolean;
    };
type EmitIngress = (event: IngressEvent) => void;

const emitIngress: EmitIngress = (event) => {
  stdout.write(`${JSON.stringify(event)}\n`);
};
const tenths = (milliseconds: number) => Math.round(milliseconds * 10) / 10;
const utc = (started: number) => Math.round(performance.timeOrigin + started);

const unmeasured = {
  answered: (response: Response) => response,
  enter: Fn.constVoid,
  stopped: (response: Response) => response,
};

const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));

/** The Questions edge issues an independent root and a fresh UUID. Join by that reference, never by caller baggage. */
export const recordQuestion = (traceId: string, response: Response) => {
  const correlationId = response.headers.get("x-correlation-id");
  if (!isCorrelation(correlationId)) {
    return;
  }
  try {
    stdout.write(
      `${JSON.stringify({ correlationId, event: "storefront.question", status: response.status, traceId })}\n`,
    );
  } catch {
    /* Diagnostics must not change an answer. */
  }
};

/** Times one route handler. Exactly one phase runs at a time, so together they make the total. */
export const ingressTimer = (
  route: IngressRoute,
  signal: AbortSignal,
  emit: EmitIngress = emitIngress,
) => {
  if (timingWindowMs() === 0) {
    return unmeasured;
  }
  const started = performance.now();
  const traceId = requestTraceId() ?? null;
  const phases: Partial<Record<IngressPhase, number>> = {};
  let phase: IngressPhase = "admission";
  let since = started;
  let abortedMs: number | null = null;
  const aborted = () => {
    abortedMs = tenths(performance.now() - started);
  };
  if (signal.aborted) {
    aborted();
  } else {
    signal.addEventListener("abort", aborted, { once: true });
  }
  const closePhase = () => {
    const now = performance.now();
    phases[phase] = tenths((phases[phase] ?? 0) + now - since);
    since = now;
  };
  const end = (response: Response, stoppedIn: IngressPhase | null) => {
    closePhase();
    signal.removeEventListener("abort", aborted);
    try {
      emit({
        abortedMs,
        event: "storefront.ingress.route",
        phases,
        route,
        startedAt: utc(started),
        status: response.status,
        stoppedIn,
        totalMs: tenths(since - started),
        traceId,
      });
    } catch {
      /* Diagnostics must not change an answer. */
    }
    return response;
  };
  return {
    answered: (response: Response) => end(response, null),
    enter: (next: IngressPhase) => {
      closePhase();
      phase = next;
    },
    stopped: (response: Response) => end(response, phase),
  };
};

const isRequestStart = Schema.is(
  Schema.Struct({
    request: Schema.instanceOf(IncomingMessage),
    response: Schema.instanceOf(ServerResponse),
  }),
);
/** Undefined for build assets and files, which no route answers. */
const surfaceOf = ({ headers, url = "/" }: IncomingMessage): IngressSurface | undefined => {
  const path = url.split("?", 1)[0] ?? "/";
  if (path === "/api/ontos/cart") {
    return "quote";
  }
  if (path.startsWith("/api/ontos/product-variants/")) {
    return "product-variants";
  }
  if (path === "/api/ontos/checkout" || path.startsWith("/api/ontos/checkout/")) {
    return "checkout";
  }
  if (path.startsWith("/api/")) {
    return "api";
  }
  if (path.startsWith("/_next/") || /\.[a-z][a-z0-9]{1,10}$/iu.test(path)) {
    return undefined;
  }
  if (headers.rsc !== "1") {
    return "html";
  }
  return headers["next-router-prefetch"] === undefined ? "rsc" : "rsc-prefetch";
};
const textHeader = (value: string | string[] | undefined) =>
  Predicate.isString(value) ? value : null;

const followRequest = (
  request: IncomingMessage,
  response: ServerResponse,
  surface: IngressSurface,
  emit: EmitIngress,
) => {
  const started = performance.now();
  const elapsed = () => tenths(performance.now() - started);
  // Read now: Next removes its own headers from the request while it answers.
  const traceId = traceIdOf(textHeader(request.headers.traceparent)) ?? null;
  const warmUp = isWarmUpVisit({ get: (name) => textHeader(request.headers[name]) });
  let bodyReadMs: number | null = null;
  let handedOffMs: number | null = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    request.once("end", () => {
      bodyReadMs = elapsed();
    });
  }
  response.once("finish", () => {
    handedOffMs = elapsed();
  });
  response.once("close", () => {
    try {
      const cache = response.getHeader("x-nextjs-cache");
      emit({
        bodyReadMs,
        cache: cacheStates.find((state) => state === cache) ?? "none",
        closedMs: elapsed(),
        event: "storefront.ingress.http",
        handedOffMs,
        outcome: response.writableFinished ? "finished" : "aborted",
        startedAt: utc(started),
        status: response.headersSent ? response.statusCode : null,
        surface,
        traceId,
        warmUp,
      });
    } catch {
      /* Diagnostics must not interrupt the server. */
    }
  });
};

/**
 * Follows every page and API request at Node's own HTTP server, outside Next: a static page stays static and its cache
 * key stays as it is. Nothing is added to a response. Returns how to stop.
 */
export const observeIngress = (emit: EmitIngress = emitIngress) => {
  const source = channel("http.server.request.start");
  const receive: ChannelListener = (message) => {
    if (!isRequestStart(message)) {
      return;
    }
    const { request, response } = message;
    const surface = surfaceOf(request);
    if (surface !== undefined) {
      followRequest(request, response, surface, emit);
    }
  };
  source.subscribe(receive);
  return () => {
    source.unsubscribe(receive);
  };
};
