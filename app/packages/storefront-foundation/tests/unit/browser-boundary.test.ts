// @rstest-environment happy-dom
import { Effect, Schema } from 'effect';
import { afterEach, expect, it, rstest } from 'effect-rstest';

afterEach(() => {
  rstest.resetModules();
});

it.effect('allows the public host profile in a browser', () =>
  Effect.gen(function* publicHost() {
    const host = yield* Effect.promise(() => import('../../src/host/index.ts'));
    expect(host.isLanguageTag('cs-CZ', new Set<string>())).toBe(true);
  }),
);

const browserRefusal = Schema.Struct({
  _tag: Schema.Literal('ServerOnlyModuleInBrowserError'),
  marker: Schema.Literal('ontos:storefront-server-only-module'),
});

const serverModules = {
  'bff/change-retry': () => import('../../src/bff/change-retry.ts'),
  'bff/cookie-names': () => import('../../src/bff/cookie-names.ts'),
  'bff/cookies': () => import('../../src/bff/cookies.ts'),
  'bff/csrf-token': () => import('../../src/bff/csrf-token.ts'),
  'bff/customer-session': () => import('../../src/bff/customer-session.ts'),
  'bff/index': () => import('../../src/bff/index.ts'),
  'bff/market-choice': () => import('../../src/bff/market-choice.ts'),
  'bff/market-selection': () => import('../../src/bff/market-selection.ts'),
  'bff/market-selection-required-error': () => import('../../src/bff/market-selection-required-error.ts'),
  'bff/page-refusal': () => import('../../src/bff/page-refusal.ts'),
  'bff/page-refused-error': () => import('../../src/bff/page-refused-error.ts'),
  'bff/redaction': () => import('../../src/bff/redaction.ts'),
  'bff/release-gate': () => import('../../src/bff/release-gate.ts'),
  'bff/request-context': () => import('../../src/bff/request-context.ts'),
  'bff/request-context-refused-error': () => import('../../src/bff/request-context-refused-error.ts'),
  'bff/request-guard': () => import('../../src/bff/request-guard.ts'),
  'bff/security-headers': () => import('../../src/bff/security-headers.ts'),
  'd24/call-limits': () => import('../../src/d24/call-limits.ts'),
  'd24/d24-page': () => import('../../src/d24/d24-page.ts'),
  'd24/d24-reader': () => import('../../src/d24/d24-reader.ts'),
  'd24/disclosure-gate': () => import('../../src/d24/disclosure-gate.ts'),
  'd24/host-admission': () => import('../../src/d24/host-admission.ts'),
  'd24/index': () => import('../../src/d24/index.ts'),
  'd24/localized-resource': () => import('../../src/d24/localized-resource.ts'),
  'd24/outcomes': () => import('../../src/d24/outcomes.ts'),
  'd24/owner-facts': () => import('../../src/d24/owner-facts.ts'),
  'd24/owner-unavailable-retry-error': () => import('../../src/d24/owner-unavailable-retry-error.ts'),
  'd24/retail-price-reads': () => import('../../src/d24/retail-price-reads.ts'),
  'd24/server-only': () => import('../../src/d24/server-only.ts'),
  'd24/storefront-credential-rejected-error': () => import('../../src/d24/storefront-credential-rejected-error.ts'),
  'd24/storefront-token-unavailable-error': () => import('../../src/d24/storefront-token-unavailable-error.ts'),
  'd24/token-provider': () => import('../../src/d24/token-provider.ts'),
  'd24/withheld-cause': () => import('../../src/d24/withheld-cause.ts'),
  'host/deployment': () => import('../../src/host/deployment.ts'),
};

for (const [name, load] of Object.entries(serverModules)) {
  it.effect(`refuses browser evaluation of ${name}`, () =>
    Effect.gen(function* refused() {
      const failure = yield* Effect.flip(
        Effect.tryPromise({ catch: (error) => error, try: () => load().then(() => true) }),
      );
      expect(Schema.is(browserRefusal)(failure)).toBe(true);
    }),
  );
}
