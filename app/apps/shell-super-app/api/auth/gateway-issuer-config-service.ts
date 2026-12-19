import { Context } from 'effect';
import type { Effect } from 'effect';

import type { GatewayIssuerConfigError, GatewayIssuerConfigValue } from './gateway-issuer-config.ts';

/**
 * The signing configuration of one Shell's gateway issuer. The issuer layer provides it with the loader it signs with,
 * and the verification of the Shell's own assertions reads it, so a Shell verifies with the key that signed.
 */
export class GatewayIssuerConfig extends Context.Service<
  GatewayIssuerConfig,
  { readonly load: Effect.Effect<GatewayIssuerConfigValue, GatewayIssuerConfigError> }
>()('@app/shell-super-app/api/auth/gateway-issuer-config-service/GatewayIssuerConfig') {}
