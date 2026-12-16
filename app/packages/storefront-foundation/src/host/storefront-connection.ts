import '../d24/server-only.ts';
import { Context } from 'effect';

import type { StorefrontDeploymentValue } from './deployment.ts';
import type { StorefrontConnectionSchema } from './profile.ts';

export interface ConnectionValue {
  readonly credentials: StorefrontDeploymentValue['credentials'];
  readonly profile: typeof StorefrontConnectionSchema.Type;
}

export class StorefrontConnection extends Context.Service<StorefrontConnection, ConnectionValue>()(
  '@app/storefront-foundation/host/storefront-connection/StorefrontConnection',
) {}
