# Effect telemetry and Maple

## Enable one deployment

Set both settings on the backend host. A missing or invalid pair disables application export. Never put a write key in a public build variable, document bootstrap, repository file or browser request.

| Host setting                  | Value                                                                                                                                                       |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ONTOS_MAPLE_ENDPOINT`        | HTTPS collector base URL without a signal suffix, credentials, query or fragment. HTTP is allowed only on loopback with `OTEL_DEPLOYMENT_ENVIRONMENT=test`. |
| `ONTOS_MAPLE_INGEST_KEY`      | Secret bearer value for this project, without the scheme. Use separate credentials for Main and Sales Stable.                                               |
| `OTEL_SERVICE_VERSION`        | Optional lowercase Git revision, 7 to 64 hexadecimal characters.                                                                                            |
| `OTEL_DEPLOYMENT_ENVIRONMENT` | Optional `local`, `development`, `test`, `preview`, `stage`, `staging` or `production`.                                                                     |

The host passes the pair to backend HTTP and Outbox workers. Each service root shares one scoped `makeTelemetryLive(appId)` across initialization and serving. It sends uncompressed OTLP/HTTP JSON to `/v1/traces`, `/v1/logs` and `/v1/metrics`. The Shell disables UltraModern's separate exporters. Existing application loggers and platform log forwarding have independent lifecycles.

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

## Verify and roll back

Check HTTP count, duration and active requests against a controlled workload. Compare statement and transaction counts, checkout waits, operation outcomes and worker lag against the same interval. Browser timings depend on PerformanceObserver support. INP is an approximation. Inspect `ontos.telemetry.dropped` and `ontos.telemetry.export.failures` for queue pressure and rejected batches. Neither can prove absence of loss during outages or process termination.

Use synthetic data to check successful, denied and failed requests. Verify the parent IDs across services and look for forbidden values in serialized bytes. Validate both service prefixes in Maple after activation. Repeat with the ingest key absent and expect unchanged application responses and zero application exports.

For rollback, remove either setting, restart only the affected backend and reload the page. Rotate a compromised key at the gateway. The runtime bounds each send to two seconds and requests a five-second final flush. Host drain deadlines can end that flush early.
