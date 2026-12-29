import type { ManagedRuntime } from 'effect';
import { createContext, useContext } from 'react';

import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import type { CartPort } from './cart-model.ts';

/** What runs the Cart's operations: a runtime that has the Cart port. */
export type CartRuntime = ManagedRuntime.ManagedRuntime<CartPort, never>;

/** A test gives the Cart screens a runtime of its own; a page does not, and runs over the browser's own. */
export const CartRuntimeContext = createContext<CartRuntime | undefined>(undefined);

/** The runtime the Cart screens run their operations in. */
export const useCartRuntime = (): CartRuntime => useContext(CartRuntimeContext) ?? browserRuntime;
