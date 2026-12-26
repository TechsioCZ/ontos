import type { ManagedRuntime } from 'effect';
import type { HttpClient } from 'effect/http';
import { createContext, useContext } from 'react';

import { browserRuntime } from '../runtime/browser-effect-runtime.ts';

/** What runs the session operations of the page: a runtime that has the HTTP client. */
export type SessionRuntime = ManagedRuntime.ManagedRuntime<HttpClient.HttpClient, never>;

/** A test gives the session screens a runtime of its own; a page does not, and runs over the browser's own. */
export const SessionRuntimeContext = createContext<SessionRuntime | undefined>(undefined);

/** The runtime the session screens run their operations in. */
export const useSessionRuntime = (): SessionRuntime => useContext(SessionRuntimeContext) ?? browserRuntime;
