---
status: proposed
---

# ADR-0040: Storefront Applications are a separate kind of delivery unit

**Proposed, 11 December 2026.** The Product Owner approved the new delivery unit and host admission in Storefront Registry on 11 December 2026 for [D25 #1562](https://github.com/TechsioCZ/ontos/issues/1562). The record stays proposed until the open points below are settled. It makes the engineering choices that [ADR-0038](0038-storefront-registry-owns-public-addresses.md) left open.

## Context

A Storefront Application is deployed independently of OntOS and reads its public addresses through the Storefront API. The repository knew two kinds of application unit, the Shell and the MicroVertical. A storefront is neither: it owns no OntOS module, joins no Application Composition and must not be given a module identity to satisfy tooling.

## Decision

### A delivery-unit kind of its own

- A storefront application is declared under `storefrontApplications` in the reference topology and in ownership, with kind `storefront-application` and a path directly under `apps/`. It is never listed as a vertical or a shared package.
- It reaches OntOS only through public contracts and HTTP. It depends on no Shell or vertical package, and no package depends on it.
- A storefront application and the packages only storefront code consumes are imported, and import other packages, by package name only. The Lean-Core check rejects a relative path or a `#` alias that crosses into or out of them, because delivery planning reads `package.json` and would not see the edge. A package that an OntOS unit also declares, such as `core-runtime` or a contract package, stays under the OntOS rules. The check does not see CSS `@import`, tsconfig `paths` or `references`, symlinks, or a computed specifier inside an application, and a `#` alias whose target is a declared package is also refused.
- CI builds and tests it with the workspace. The OntOS deployment plan deploys no OntOS unit, migrator or SpiceDB step for it or for packages that only storefront applications consume.
- `apps/storefront-reference` is the reference application, deployed once per Storefront. `packages/storefront-url-contracts` holds the versioned address contracts and `packages/storefront-foundation` the server-only behaviour storefronts share.

### Rendering: Modern.js streaming server rendering

Two throwaway prototypes were built and probed over HTTP: Modern.js server rendering, and an Effect HTTP server with `react-dom/server`. Both could set the status, `Location` and headers before the first byte, return complete HTML without browser JavaScript and render `@techsio/ui-kit`. Modern.js is kept because it is the repository's frontend framework and already provides routing, hydration and asset building, which the other option would have to rebuild. Three constraints come with it.

- The application composes plain `@modern-js/app-tools`. The UltraModern preset refuses an application that has no Shell or vertical topology identity. The runtime's disabled-RSC stubs are therefore aliased in `modern.config.ts`, and the application declares `@modern-js/runtime-extensions`.
- Server rendering uses streaming mode, the only mode that reports a render failure, but nothing streams to the client. A server middleware reads the whole page before it releases it, because for a browser user agent React reports a late failure after the first byte. The time to first byte is therefore the time of the whole render.
- A failed response is replaced by a plain-text one with `cache-control: no-store` and none of the original headers. A response has failed when it is a 500, when the renderer logged an error before the end of the page, when the page hydrates a JavaScript `Error` (TanStack Router writes its message into the HTML, also for a rejected loader promise that nothing awaited), when the page cannot be read to its end, or when it takes longer than 30 seconds. A 2xx or 500 becomes 500 and any other status stays. The router also logs a not-found as an error, so its page is released when it answers 404 and refused when it would answer 2xx.
- The guard does not see error text that application code renders or returns as data itself, or a rejection value that is not an `Error`. It relies on the framework's log events and on the router's serialization format. Both were checked against the built application over HTTP by hand, not by an automated test.
- The status is decided when the shell is ready. Content that decides the status or carries the page's meaning must not render behind a Suspense boundary, which a browser without JavaScript would not reveal.

### Registry owns routing data

The [15 December amendment](https://github.com/TechsioCZ/ontos/issues/2244) settles host admission,
storage and consumer authentication. Registry enforces unique active host claims across Tenants and
owns language configuration, address revisions and history. The application reads host bindings and
public addresses from D24 using its existing Storefront Client binding. The application deploys
without address storage, migrations or recovery files.

Search and Channel Publication call Registry with their own scoped workload identities. The earlier
issuer spike tested authentication to a standalone application. These calls now stay inside OntOS.

## Open

- **Release pipeline.** No stage or production pipeline for storefront applications exists. The built `.output` entry does not start on its own with the plain composition; `modern serve` does.
