import { Context } from 'effect';

import type { OwnerReadCalls, OwnerReadContext, OwnerReadPolicy } from './contract.ts';

/** Adopter-installed governed owner reads and trusted request authority. Never decoded from business input. */
export class OwnerReadAccess extends Context.Service<
  OwnerReadAccess,
  {
    readonly calls: OwnerReadCalls;
    readonly context: OwnerReadContext;
    readonly policy: OwnerReadPolicy;
  }
>()('@app/core-runtime/search/owner-coverage/access/OwnerReadAccess') {}
