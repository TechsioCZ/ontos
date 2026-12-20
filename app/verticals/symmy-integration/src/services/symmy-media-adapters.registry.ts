import { Context } from 'effect';

import type { SymmyEffectAdapter } from './symmy-effect-adapters.service.ts';

/**
 * The product image adapters. Only the job worker provides them: they alone reach outside the platform, and a
 * synchronous admission plans no image, so its host provides none.
 */
export class SymmyMediaAdapters extends Context.Service<
  SymmyMediaAdapters,
  { readonly adapters: readonly SymmyEffectAdapter[] }
>()('@app/symmy-integration/services/symmy-media-adapters.registry/SymmyMediaAdapters') {}
