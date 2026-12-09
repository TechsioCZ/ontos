import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { Context } from 'effect';

import type { RunState } from './run-state.ts';

/** The durable run state of one verified seller transaction; steps yield it instead of constructing it. */
export class RunStateService extends Context.Service<
  RunStateService,
  { readonly forScope: (invoker: ScopedRoutineInvoker, options?: { readonly runnerId: string }) => RunState }
>()('@app/commerce-search/projection/run/run-state-service/RunStateService') {}
