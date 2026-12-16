import '../d24/server-only.ts';
import type { StorefrontPageResponse } from '@app/commerce-storefront-api-contracts/host-bindings';
import { Config, Context, Effect, Layer, Redacted, Schema } from 'effect';

import {
  STOREFRONT_CLIENT_ID_ENV,
  STOREFRONT_CLIENT_SECRET_ENV,
  STOREFRONT_DEPLOYMENT_PROFILE_ENV,
} from './environment.ts';
import { mismatchedMembers } from './mismatched-members.ts';
import { StorefrontProfileInvalidError } from './profile-invalid-error.ts';
import type { StorefrontDeploymentProfile } from './profile.ts';
import { StorefrontConnectionSchema, StorefrontDeploymentProfileSchema } from './profile.ts';

import { StorefrontConnection } from './storefront-connection.ts';

export { StorefrontConnection } from './storefront-connection.ts';
export type { ConnectionValue } from './storefront-connection.ts';

export interface StorefrontDeploymentValue {
  readonly credentials: {
    readonly clientId: Redacted.Redacted;
    readonly clientSecret: Redacted.Redacted;
  };
  readonly profile: StorefrontDeploymentProfile;
  /** The authenticated response belongs exclusively to this inbound request. */
  readonly response?: StorefrontPageResponse;
}

const invalid = (reason: string) => (cause: unknown) =>
  new StorefrontProfileInvalidError({ cause: Redacted.make(cause), reason });

const decodeProfile = Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontDeploymentProfileSchema), {
  onExcessProperty: 'error',
});

const credential = Effect.fn('StorefrontDeployment.credential')(function* readCredential(name: string) {
  const value = yield* Config.Redacted(name).pipe(
    Effect.mapError(invalid(`The storefront client credential ${name} is missing`)),
  );
  return Redacted.value(value).trim() === ''
    ? yield* new StorefrontProfileInvalidError({ reason: `The storefront client credential ${name} is empty` })
    : value;
});

const statedProfile = Config.Redacted(STOREFRONT_DEPLOYMENT_PROFILE_ENV).pipe(
  Effect.mapError(invalid(`The storefront deployment profile ${STOREFRONT_DEPLOYMENT_PROFILE_ENV} is missing`)),
  Effect.flatMap((source) =>
    decodeProfile(Redacted.value(source)).pipe(
      Effect.catchTag('SchemaError', (mismatch) =>
        Effect.fail(
          invalid(
            `The storefront deployment profile ${STOREFRONT_DEPLOYMENT_PROFILE_ENV} is not valid at: ${mismatchedMembers(mismatch)}`,
          )(mismatch),
        ),
      ),
    ),
  ),
);

const loadStorefrontDeployment = Effect.gen(function* loadDeployment() {
  const { clientId, clientSecret, profile } = yield* Effect.all(
    {
      clientId: credential(STOREFRONT_CLIENT_ID_ENV),
      clientSecret: credential(STOREFRONT_CLIENT_SECRET_ENV),
      profile: statedProfile,
    },
    { concurrency: 1 },
  );
  return { credentials: { clientId, clientSecret }, profile };
});

/** The deployment as it states itself. Building its layer is startup, and an invalid statement fails it. */
export class StorefrontDeployment extends Context.Service<StorefrontDeployment, StorefrontDeploymentValue>()(
  '@app/storefront-foundation/host/deployment/StorefrontDeployment',
) {
  static readonly layer = Layer.effect(StorefrontDeployment, loadStorefrontDeployment);
}

export const connectionLayer = Layer.effect(
  StorefrontConnection,
  Effect.gen(function* connection() {
    const source = yield* Config.Redacted(STOREFRONT_DEPLOYMENT_PROFILE_ENV);
    const profile = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(StorefrontConnectionSchema), {
      onExcessProperty: 'error',
    })(Redacted.value(source)).pipe(Effect.mapError(invalid('Invalid storefront connection')));
    const { clientId, clientSecret } = yield* Effect.all(
      { clientId: credential(STOREFRONT_CLIENT_ID_ENV), clientSecret: credential(STOREFRONT_CLIENT_SECRET_ENV) },
      { concurrency: 1 },
    );
    return { credentials: { clientId, clientSecret }, profile };
  }),
);
