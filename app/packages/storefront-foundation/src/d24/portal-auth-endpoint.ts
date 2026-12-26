import './server-only.ts';
import { Context } from 'effect';
import type { Option } from 'effect';

/**
 * Where the portal's routes are as the application's backend reaches them: `<origin>/<prefix>/api/portal-auth`. A
 * deployment that states none has no portal: nobody can be signed in, and the relay says it is unavailable.
 */
export class PortalAuthEndpoint extends Context.Service<
  PortalAuthEndpoint,
  { readonly baseUrl: Option.Option<string> }
>()('@app/storefront-foundation/d24/portal-auth-endpoint/PortalAuthEndpoint') {}
