import type { OperationalScope, ScopedRoutineInvoker } from '@app/core-runtime';

import type { ChannelPublicationTransaction as Transaction } from '../database/client.ts';

/**
 * What the lifecycle needs of a transaction: the statements and the Tenant the database scope was installed for. An
 * Action hands in Core's scoped executor; a worker hands in its own Tenant transaction, which Core's brand cannot name.
 */
export interface LifecycleTransaction extends ScopedRoutineInvoker {
  readonly delete: Transaction['delete'];
  readonly insert: Transaction['insert'];
  readonly scope: Readonly<Pick<OperationalScope, 'tenantId'>>;
  readonly select: Transaction['select'];
  readonly update: Transaction['update'];
}
