import { Context } from 'effect';

import type { RelationshipContext, RelationshipPolicy, RelationshipRegistration } from './contract.ts';

/** Adopter-installed relationship policy, registry and trusted request authority. */
export class RelationshipAccess extends Context.Service<
  RelationshipAccess,
  {
    readonly context: RelationshipContext;
    readonly policy: RelationshipPolicy;
    readonly registrations: readonly RelationshipRegistration[];
  }
>()('@app/core-runtime/search/relations/access/RelationshipAccess') {}
