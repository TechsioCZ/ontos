import type { ManagedRuntime } from 'effect';
import { createContext, useContext } from 'react';

import type { LineLabelStore } from '../cart/cart-line-labels.ts';
import { memoryLabelStore, sessionLabelStore } from '../cart/cart-line-labels.ts';
import { browserRuntime } from '../runtime/browser-effect-runtime.ts';
import type { CheckoutPort, PendingSubmissionStore } from './checkout-model.ts';
import { memoryPendingStore, sessionPendingStore } from './checkout-model.ts';

/**
 * What runs the Checkout operations: a runtime that has the Checkout port, where the tab keeps its submission, and the
 * names the storefront gave the Variants it sent to the Cart.
 */
export interface CheckoutEnvironment {
  readonly labels: LineLabelStore;
  readonly pending: PendingSubmissionStore;
  readonly runtime: ManagedRuntime.ManagedRuntime<CheckoutPort, never>;
}

/** A test gives the Checkout screen an environment of its own; a page runs over the browser's own. */
export const CheckoutEnvironmentContext = createContext<CheckoutEnvironment | undefined>(undefined);

/** The tab's session storage; a browser that refuses it (a sandboxed frame) keeps nothing past the page. */
const sessionStorageOfPage = (): Storage | undefined => {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
};

const storageOfPage = sessionStorageOfPage();

/** The environment of a page in a browser: one per page load, as the browser's own runtime is. */
const pageEnvironment: CheckoutEnvironment = {
  labels: storageOfPage === undefined ? memoryLabelStore() : sessionLabelStore(storageOfPage),
  pending: storageOfPage === undefined ? memoryPendingStore() : sessionPendingStore(storageOfPage),
  runtime: browserRuntime,
};

/** The environment the Checkout screen runs in. */
export const useCheckoutEnvironment = (): CheckoutEnvironment =>
  useContext(CheckoutEnvironmentContext) ?? pageEnvironment;
