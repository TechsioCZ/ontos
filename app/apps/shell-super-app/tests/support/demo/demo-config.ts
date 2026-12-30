import { Config, Redacted, Schema } from 'effect';

/** Where the local demo serves its Shell. */
export const demoShell = 'http://localhost:3020';

export const demoCredential = Config.Redacted('ONTOS_DEMO_PASSWORD').pipe(
  Config.withDefault(Redacted.make('password1234')),
);

export const compositionPort = Config.schema(
  Schema.Int.check(Schema.isBetween({ maximum: 65_535, minimum: 1 })),
  'DEMO_COMPOSITION_PORT',
).pipe(Config.withDefault(3041));

export const allowStorefrontOrder = Config.schema(
  Schema.Literals(['0', '1']),
  'ONTOS_DEMO_ALLOW_STOREFRONT_ORDER',
).pipe(
  Config.withDefault('0'),
  Config.map((value) => value === '1'),
);
