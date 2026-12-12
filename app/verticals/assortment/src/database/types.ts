import type { ReadServiceFactory } from '@app/core-runtime';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import type { assortmentRelations } from './schema.ts';

export type AssortmentDatabaseExecutor = EffectPgDatabase<typeof assortmentRelations>;

/**
 * What the OntOS Search staff index of Assortment needs of an owner transaction: reading the stored records, invoking
 * the owner and Core staff routines, and its scope — never the transaction itself.
 */
export type AssortmentStaffSearchTransaction = Pick<
  Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0],
  'invoke' | 'scope' | 'select'
>;
