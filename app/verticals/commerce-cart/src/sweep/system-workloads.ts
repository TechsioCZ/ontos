import { registerSystemWorkload } from '@app/core-runtime';

/*
 * The non-human caller of this module (#1978): the inactivity sweep's own loop in the worker process. Declaring it in the
 * manifest names the key Core may enroll a Tenant's system Principal for; a declaration admits nobody by itself, and the
 * sweep Action admits only a principal bound to this key.
 */
export const inactivitySweepWorkload = registerSystemWorkload({ jobKey: 'commerce.cart.inactivity-sweep' });

export const commerceCartSystemWorkloads = [inactivitySweepWorkload];
