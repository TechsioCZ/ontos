import { registerSystemWorkload } from '@app/core-runtime';

/*
 * The non-human callers of this module (#1738, #1739, #1741). Declaring them in the manifest names the keys Core may
 * enroll a Tenant's system Principal for (`core.identity.change-system-workload-enrollment`, an operator step per
 * Tenant). A declaration admits nobody by itself: an Action or Read admits only a principal bound to its key.
 */

export const revisionBuilderWorkload = registerSystemWorkload({
  jobKey: 'commerce.channel-publication.revision-builder',
});
export const withdrawalWorkload = registerSystemWorkload({ jobKey: 'commerce.channel-publication.withdrawal-worker' });
export const refreshSchedulerWorkload = registerSystemWorkload({
  jobKey: 'commerce.channel-publication.refresh-scheduler',
});
export const signalIntakeWorkload = registerSystemWorkload({ jobKey: 'commerce.channel-publication.signal-intake' });

export const channelPublicationSystemWorkloads = [
  revisionBuilderWorkload,
  withdrawalWorkload,
  refreshSchedulerWorkload,
  signalIntakeWorkload,
];
