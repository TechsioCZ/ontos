import { Duration } from 'effect';

/**
 * An order the integrator has not reported for this long after it became exportable waits on the ERP longer than its
 * pulls should take (two 15-minute ticks). Ours, not an AKROS time limit; staff list and filter share it.
 */
export const ERP_IMPORT_OVERDUE_AFTER = Duration.minutes(30);
