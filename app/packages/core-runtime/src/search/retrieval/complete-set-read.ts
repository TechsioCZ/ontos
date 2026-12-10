import { Context } from 'effect';
import type { Effect } from 'effect';
import type { OperationalScope } from '../../operations/context.ts';
import type { RetrievalGroup, RetrievalRequest } from './contracts.ts';
import type { RetrievalCompleteRead, RetrievalPortFailure } from './ports.ts';

export interface CoreSearchCompleteSetReadService {
  readonly read: (
    scope: OperationalScope,
    input: {
      readonly group: RetrievalGroup;
      readonly ownerSort:
        | { readonly direction: 'asc' | 'desc'; readonly kind: 'owner-metric'; readonly metric: string }
        | { readonly kind: 'none' };
      readonly request: RetrievalRequest;
    },
  ) => Effect.Effect<RetrievalCompleteRead, RetrievalPortFailure>;
}

export class CoreSearchCompleteSetRead extends Context.Service<
  CoreSearchCompleteSetRead,
  CoreSearchCompleteSetReadService
>()('@app/core-runtime/search/retrieval/complete-set-read/CoreSearchCompleteSetRead') {}
