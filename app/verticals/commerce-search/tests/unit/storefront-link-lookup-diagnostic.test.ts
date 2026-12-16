import { Effect, Layer, Logger } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  STOREFRONT_LINK_LOOKUP_NOT_CONFIGURED,
  StorefrontLinkLookupDiagnosticLive,
} from '../../src/integrations/storefront-addresses/link-lookup-diagnostic.ts';

it.effect('says once at start that no storefront address lookup is installed, and names no secret or address', () =>
  Effect.gen(function* diagnostic() {
    const entries: string[] = [];
    yield* Layer.build(StorefrontLinkLookupDiagnosticLive).pipe(
      Effect.scoped,
      Effect.provideService(
        Logger.CurrentLoggers,
        new Set([Logger.make((options) => entries.push(JSON.stringify(Logger.formatStructured.log(options))))]),
      ),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toContain('storefront-link-lookup-not-configured');
    expect(entries[0]).toContain('"level":"WARN"');
    expect(STOREFRONT_LINK_LOOKUP_NOT_CONFIGURED).not.toMatch(/https?:|token|secret|bearer/iu);
  }),
);
