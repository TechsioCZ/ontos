import { Context } from 'effect';

import type { TenantIntentLoader } from '../../packages/core-runtime/src/access/intent/tenant-intent-loader.ts';
import type { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';

/**
 * The release access step's own runtime database, bound at the root and separate from the administrative publication
 * database: the intent reader, and the database the Core writer journals, fences and ensures each Tenant's release
 * actor on. Both connect as the enrolled shared runtime role, never as the administrator.
 */
export class ReleaseAccessRuntime extends Context.Service<
  ReleaseAccessRuntime,
  {
    readonly database: (typeof CoreDatabase)['Service'];
    readonly loader: (typeof TenantIntentLoader)['Service'];
  }
>()('@app/scripts/zerops/ReleaseAccessRuntime') {}
