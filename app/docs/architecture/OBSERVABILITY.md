# Effect telemetry and Maple

## Default behavior

Effect starts traces, logs and metrics automatically. There is no enable flag. Each service root shares one scoped `makeTelemetryLive(appId)` across initialization and serving. The Shell uses this exporter in place of UltraModern's parallel exporters. Application loggers and platform log forwarding continue independently.

**Development.** Run `pnpm dev` and open [Maple Local](http://127.0.0.1:4318). On Linux and macOS (x64 or ARM64), the first run downloads Maple Local 0.7.1, verifies the archive against its pinned SHA-256 digest and caches the executable and data under `$XDG_CACHE_HOME/ontos` or `~/.cache/ontos`. The server binds to loopback and runs alongside the application. The launcher reuses a receiver on port 4318 only after it accepts empty OTLP JSON requests for traces, logs and metrics. All processes, including those launched separately, check the corresponding signal before sending each local batch without credentials. This checks protocol compatibility. Use a trusted local network namespace because a process on loopback can impersonate a receiver. Run `pnpm dev:maple` for the receiver alone. Collector downtime can lose batches without blocking business operations.

**Main and Sales Stable.** The Zerops `app` service holds a different sensitive `ONTOS_MAPLE_INGEST_KEY` for each project. This credential selects the built-in Internal Infra Maple gateway. No endpoint setting or per-owner setup is needed. The host passes the credential only to backend HTTP and Outbox workers. Keep it out of builds, browser requests and source control. A missing or malformed credential falls back to local delivery without forwarding the key.

The exporter sends uncompressed OTLP/HTTP JSON to `/v1/traces`, `/v1/logs` and `/v1/metrics`. An explicit `ONTOS_MAPLE_ENDPOINT` with a key overrides the managed destination for controlled tests. It must use HTTPS except for loopback with `OTEL_DEPLOYMENT_ENVIRONMENT=test`. Invalid overrides fall back to unauthenticated loopback. `OTEL_SERVICE_VERSION` and `OTEL_DEPLOYMENT_ENVIRONMENT` supply optional resource metadata.

The shared Maple gateway qualifies `service.name` with `main.` or `sales-stable.` using the credential. It replaces the resource, including optional version and environment attributes. This separates service names in a shared dataset. Anyone with access to that dataset may see both projects.

## Follow one request

1. On a signed-in Shell page, check the same-origin POST to `/shell-super-app-api/telemetry/enabled`. Only HTTP 204 starts the page SDK. A restored page asks again. The browser sends projected batches with session cookies to the Shell using `application/otlp+json`.
2. Run an instrumented action. Start with `ontos.ui.completed` and follow its OTLP trace ID. Expect `ui.action`, `OperationGateway.invoke`, separate issuer and owner HTTP client spans, native server spans, and `shell.relay` where a relay performs a downstream call. A background gateway load can have its own invocation root. Explicit caller headers and propagation opt-outs take precedence. Wrap a new intent once with `withBrowserTelemetry` outside its retries.
3. Filter `ontos.request.completed` by service and trace ID. Each observed router dispatch contributes a completion with method, registered route template, status when available, outcome, duration, Cause counts, operation count, SQL executions and summed statement time. A single governed operation adds its registered module, name, kind, result and replay flag. Multiple operations retain their individual spans. Parallel SQL durations may sum to more than wall time.
4. Inspect the `action` or `read` and its PostgreSQL spans. The native driver supplies statement and transaction spans. Physical connections may have a separate trace linked from the checkout. A denied operation need not execute business SQL. A stream completes at body termination or cancellation. A failure translated outside the router can have an unknown status.
5. Inspect `outbox.publish` at the insert and `ontos.job.completed` at the worker. An insert can still roll back. Durable messages carry no trusted producer span context, so a separate consumer trace is expected.

## What crosses the boundary

The serializer reconstructs resources, spans, links, log events and metric points using the allowlists in [otlp-values.ts](../../packages/core-runtime/src/observability/otlp-values.ts) and [otlp-metrics.ts](../../packages/core-runtime/src/observability/otlp-metrics.ts). Only the router and Core registrations populate the bounded template and operation dictionaries. Unknown native span names become generic categories to retain ancestry. SQL, bindings, request bodies, raw URLs, headers, stack traces, error text and free-form logs are excluded. Trace context is correlation data and grants no access.

Shell intake requires the same origin and an authenticated session. Set the existing `BETTER_AUTH_URL` to the public Shell URL when TLS terminates at the host. The router otherwise checks its own request origin. Forwarded headers cannot change this decision. It checks size, freshness and signal structure, replaces identity with `browser`, and projects again before authenticated export. Per router, limits are 32 KiB and 32 records or points per batch, 16 concurrent requests, 600 attempts per minute and 30 batches per session per minute. Intake is excluded from request observation to avoid feedback.

## Local request diagnostics

Owner decision: only the application's local error and warning output may include the visitor's real IP,
user agent, browser, platform, client kind and device cookie digest. These are untrusted diagnostic hints,
not identity. Use the generated request ID to join the restricted audit row. The router takes this projection
from the same request evidence used by the audit writer. It adds correlation, method, query-free path, route
template, module, response status, elapsed time and projected failure details. A failed HTTP client exchange
can also supply the target path, module, status and timing. A connection failure has no response status.

Do not attach this projection to Effect annotations, spans or metrics. `makeTelemetryLive` merges an OTLP
logger with the local loggers; its serializer exports only the allowed telemetry events and attributes, not
the local console record. Server and SSR errors outside the router have no audit context and report only
safe transport and error facts. An interrupted Shell request with a confirmed disconnect is a 499, not a
server fault. Never print a header map, credential, query, body, SQL, arbitrary exception message or object.

## Verify delivery

Check HTTP count, duration and active requests against a controlled workload. Compare statement and transaction counts, checkout waits, operation outcomes and worker lag against the same interval. Browser timings depend on PerformanceObserver support. INP is an approximation. Inspect `ontos.telemetry.dropped` and `ontos.telemetry.export.failures` for queue pressure and rejected batches. Neither can prove absence of loss during outages or process termination.

Use synthetic data to check successful, denied and failed requests. Verify the parent IDs across services and look for forbidden values in serialized bytes. Check both project prefixes in Maple. Without a project credential, verify the same signals in Maple Local and check that no request carries a bearer token. A successful handshake proves session admission only. Check stored spans to confirm delivery.

The backend bounds each send to four seconds and requests a five-second final flush. Browser batch requests allow seven seconds for session validation and forwarding. Host drain deadlines can end the final flush early. Rotate a compromised credential at the gateway and replace it on the affected backend.
