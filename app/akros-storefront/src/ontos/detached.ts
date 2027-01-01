import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<true>();

/**
 * Work whose answer every visitor gets: shared reads, their renewals, feeds and warm-ups. It may outlive the request
 * that started it, and never reads that request's session (`session-company.ts`).
 */
export const inDetached = <A>(work: () => A): A => scope.run(true, work);
export const isDetached = (): boolean => scope.getStore() === true;
