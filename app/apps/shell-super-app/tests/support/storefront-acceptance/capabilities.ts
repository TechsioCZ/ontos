import { Effect, Match } from 'effect';

import type { Repository } from './repository.ts';
import { CapabilitySchema } from './scenario.ts';
import type { Capability, Lane } from './scenario.ts';

/*
 * Which D25 features exist in the tree this run belongs to. A lane builds its feature in parallel with the others, so
 * the harness cannot assume it: a scenario whose feature is not there is NOT_RUN, which is neither a pass nor a failure.
 *
 * A detector looks for what the owning lane leaves behind (an implementation of a port, a route file, a wiring line).
 * A library that implements a port is not yet a deployment that runs it, so what a scenario observes through a running
 * application also needs the detector of its composition root.
 * It is deliberately conservative: a detector that is too strict only keeps a scenario NOT_RUN, it can never produce a
 * PASS, because a PASS also needs a runner and the artifact that runner records. When a lane lands with a different
 * shape, e1 adjusts that one rule.
 */

type Rule =
  | { readonly kind: 'exists'; readonly path: string }
  | { readonly kind: 'matches'; readonly path: string; readonly pattern: RegExp }
  /** Some non-test source file below `directory` whose text matches. */
  | { readonly directory: string; readonly kind: 'any-source'; readonly pattern: RegExp }
  /** Some non-test source file below `directory` whose own path matches. */
  | { readonly directory: string; readonly kind: 'any-path'; readonly pattern: RegExp };

const exists = (path: string): Rule => ({ kind: 'exists', path });
const matches = (path: string, pattern: RegExp): Rule => ({ kind: 'matches', path, pattern });
const anySource = (directory: string, pattern: RegExp): Rule => ({ directory, kind: 'any-source', pattern });
const anyPath = (directory: string, pattern: RegExp): Rule => ({ directory, kind: 'any-path', pattern });

interface Detector {
  readonly describe: string;
  /** The lane that builds the feature. */
  readonly lane: Lane;
  readonly rules: readonly Rule[];
}

const foundation = 'packages/storefront-foundation/src';
const application = 'apps/storefront-reference';
const registry = 'verticals/storefront-registry/src';
const isTestSource = (path: string) =>
  /(?:\.test\.|\/tests?\/|\/testing\/)/u.test(path) || !/\.[cm]?[jt]sx?$/u.test(path);

/**
 * A source file without its comments, so a rule is satisfied by code and never by a sentence that names the feature.
 * Comments are removed even when that also removes a `//` inside a string: a detector that is too strict only keeps a
 * scenario NOT_RUN.
 */
export const withoutComments = (text: string): string =>
  text.replaceAll(/\/\*[\s\S]*?\*\//gu, ' ').replaceAll(/(?<![:"'`])\/\/[^\n]*/gu, ' ');

/** An export of a name from a module, either as a declaration or in an `export { ... }` list. */
const exported = (name: string): RegExp =>
  new RegExp(
    String.raw`export\s+(?:declare\s+)?(?:abstract\s+)?(?:const|let|class|function|enum|type|interface)\s+${name}\b|export\s*(?:type\s*)?\{[^}]*\b${name}\b[^}]*\}`,
    'u',
  );
/** A Layer built for a service (`Layer.effect(Service, ...)`, `Layer.succeed(Service, ...)`), as an adapter provides it. */
const providesLayer = (service: string): RegExp => new RegExp(String.raw`\bLayer\.\w+\(\s*${service}\b`, 'u');
const both = (...patterns: readonly RegExp[]) =>
  new RegExp(patterns.map((pattern) => `(?=[\\s\\S]*(?:${pattern.source}))`).join(''), 'u');
/** A value import of a name from a module: an `import type` or a local declaration of the name does not count. */
const imported = (name: string, module: string): RegExp =>
  new RegExp(String.raw`import\s*\{[^}]*\b${name}\b[^}]*\}\s*from\s*'${module}'`, 'u');

export const detectors = {
  'a1.host-admission': {
    describe:
      'the HostAdmission port, the ingress and the host normalizer exported from the foundation host module, and the Registry action that claims a host',
    lane: 'a1',
    rules: [
      matches(
        `${foundation}/host/index.ts`,
        both(exported('HostAdmission'), exported('resolveIngress'), exported('normalizeHost')),
      ),
      matches(
        `${registry}/actions/claim-storefront-host.action.ts`,
        /export\s+const\s+claimStorefrontHostAction\s*=\s*defineAction\(/u,
      ),
    ],
  },
  'a1.host-binding-wired': {
    describe: 'a non-test Layer that provides HostAdmission from the Registry, so a host binding can move at run time',
    lane: 'a1',
    rules: [anySource(foundation, providesLayer('HostAdmission'))],
  },
  'a2.route-targets': {
    describe: 'the route target resolver exported from the foundation routing module',
    lane: 'a2',
    rules: [
      exists(`${foundation}/routing/resolve-route-target.ts`),
      matches(`${foundation}/routing/index.ts`, exported('resolveRouteTarget')),
    ],
  },
  'b1.address-store': {
    describe: 'the Registry Read that loads reservations through its scoped routine',
    lane: 'b1',
    rules: [
      matches(
        `${registry}/api/storefront-addresses.read.ts`,
        both(exported('storefrontAddressesRead'), /read_storefront_addresses/u),
      ),
    ],
  },
  'b2.address-changes': {
    describe: 'the governed Registry Action for canonical moves, redirects and retirements',
    lane: 'b2',
    rules: [
      matches(`${registry}/actions/change-storefront-address.action.ts`, exported('changeStorefrontAddressAction')),
    ],
  },
  'b3.http-outcomes': {
    describe: 'a non-test Layer that provides StorefrontUrlResolution in the foundation resolution module',
    lane: 'b3',
    rules: [anySource(`${foundation}/resolution`, providesLayer('StorefrontUrlResolution'))],
  },
  'c1.confidential-path': {
    describe: 'the BFF guard and the D24 reader of the confidential browser to backend path, exported',
    lane: 'c1',
    rules: [
      matches(`${application}/src/bff/storefront-guard.ts`, exported('guardStorefrontRequest')),
      matches(`${foundation}/d24/d24-reader.ts`, exported('D24Reader')),
    ],
  },
  'c1.guard-wired': {
    describe:
      'the BFF guard registered on the application server: the plugin is in the plugins of server/modern.server.ts and pushes the guard as a pre-middleware',
    lane: 'c1',
    rules: [
      matches(
        `${application}/server/modern.server.ts`,
        both(
          /import\s*\{[^}]*\bstorefrontGuardPlugin\b[^}]*\}\s*from/u,
          /plugins\s*:\s*\[[^\]]*\bstorefrontGuardPlugin\b/u,
        ),
      ),
      matches(
        `${application}/server/storefront-server.ts`,
        both(/\bserveStorefrontRequest\b/u, /middlewares\.push\(/u),
      ),
    ],
  },
  'c1.resolution-wired': {
    describe:
      'the composition root of the reference application provides per-request Registry address resolution, the Registry host admission and the production disclosure gate of the foundation',
    lane: 'c1',
    rules: [
      matches(
        `${application}/src/entry.storefront-backend.ts`,
        both(
          imported('D24DisclosureGate', '@app/storefront-foundation/d24'),
          imported('D24HostAdmission', '@app/storefront-foundation/d24'),
          /\bregistryPageLayer\b/u,
        ),
      ),
      matches(`${foundation}/d24/disclosure-gate.ts`, providesLayer('DisclosureGate')),
      matches(
        `${application}/src/entry.storefront-backend.ts`,
        imported('registryPageLayer', '@app/storefront-foundation/resolution'),
      ),
    ],
  },
  'c2.rendered-pages': {
    describe: 'the catch-all page route, or a nested page route, of the reference application below the root page',
    lane: 'c2',
    rules: [anyPath(`${application}/src/routes`, /\/routes\/(?:address\.tsx|[^/]+\/(?:.*\/)?page\.tsx)$/u)],
  },
  'c5.display-price': {
    describe: 'the price view of the reference application',
    lane: 'c5',
    rules: [exists(`${application}/src/storefront/price-view.tsx`)],
  },
  'd1.public-lookup': {
    describe: 'D24 mounts distinct localized product, article and homepage reads',
    lane: 'd1',
    rules: [
      matches(
        'verticals/commerce-storefront-api/api/ingress/products-ingress.ts',
        /routeKey:\s*'products\.localized'/u,
      ),
      matches(
        'verticals/commerce-storefront-api/api/ingress/contents-ingress.ts',
        both(/routeKey:\s*'contents\.localized'/u, /routeKey:\s*'contents\.homepage'/u),
      ),
    ],
  },
  'd1.registry-reader': {
    describe: 'Registry mounts the protected address Read for scoped workloads',
    lane: 'd1',
    rules: [
      matches(`${registry}/api/storefront-addresses.read.ts`, /read_scoped_storefront_addresses/u),
      matches('verticals/storefront-registry/api/index.ts', /storefrontAddressesReadApiLive/u),
    ],
  },
  'd2.change-recovery': {
    describe: 'Registry inventory has a revision-bound cursor and reports conflicts',
    lane: 'd2',
    rules: [
      matches(
        'packages/storefront-url-contracts/src/apis/storefront-addresses.ts',
        both(/profileRevision/u, /CONFLICT/u),
      ),
    ],
  },
  'd3.search-handoff': {
    describe: 'the Search API composition installs the storefront address lookup of its hits',
    lane: 'd3',
    rules: [anySource('verticals/commerce-search/api', /\bStorefrontAddressesLookup\w*/u)],
  },
} satisfies Record<Capability, Detector>;

export interface CapabilityReport {
  /** What each detector found, by capability, for the report. */
  readonly evidence: ReadonlyMap<Capability, string>;
  readonly present: ReadonlySet<Capability>;
}

/** The lane that builds a feature. */
export const laneOf = (capability: Capability): Lane => detectors[capability].lane;

const nonTestSources = (repository: Repository, directory: string) =>
  repository.sources(directory).pipe(Effect.map((paths) => paths.filter((path) => !isTestSource(path))));

const ruleHolds = (repository: Repository, rule: Rule): Effect.Effect<boolean> =>
  Match.value(rule).pipe(
    Match.discriminator('kind')('exists', ({ path }) => repository.exists(path)),
    Match.discriminator('kind')('matches', ({ path, pattern }) =>
      repository.read(path).pipe(Effect.map((text) => pattern.test(withoutComments(text)))),
    ),
    Match.discriminator('kind')('any-path', ({ directory, pattern }) =>
      nonTestSources(repository, directory).pipe(Effect.map((paths) => paths.some((path) => pattern.test(path)))),
    ),
    Match.discriminator('kind')('any-source', ({ directory, pattern }) =>
      nonTestSources(repository, directory).pipe(
        Effect.flatMap((paths) => Effect.all(paths.map((path) => repository.read(path)))),
        Effect.map((texts) => texts.some((text) => pattern.test(withoutComments(text)))),
      ),
    ),
    Match.exhaustive,
  );

/** Runs every detector against the checkout. */
export const detectCapabilities = Effect.fn('StorefrontAcceptance.detectCapabilities')(function* detect(
  repository: Repository,
) {
  const present = new Set<Capability>();
  const evidence = new Map<Capability, string>();
  for (const capability of CapabilitySchema.literals) {
    const detector: Detector = detectors[capability];
    const holds = yield* Effect.all(detector.rules.map((rule) => ruleHolds(repository, rule)));
    const found = holds.every(Boolean);
    if (found) {
      present.add(capability);
    }
    evidence.set(capability, `${found ? 'present' : 'absent'}: ${detector.describe}`);
  }
  return { evidence, present } satisfies CapabilityReport;
});
