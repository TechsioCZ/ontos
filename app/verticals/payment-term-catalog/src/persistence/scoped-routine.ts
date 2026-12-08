import { defineScopedRoutine } from '@app/core-runtime';
import { Schema } from 'effect';

const PaymentTermRoutineRowSchema = Schema.Struct({ payload: Schema.Unknown });
export type PaymentTermRoutineRow = typeof PaymentTermRoutineRowSchema.Type;

const ownerModuleKey = 'payment.term-catalog';
const schema = 'payment_term_catalog';

export const getCurrentPaymentTermRoutine = defineScopedRoutine({
  name: 'get_current',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: PaymentTermRoutineRowSchema,
  routineKey: 'catalog.get-current',
  schema,
});

export const createPaymentTermRoutine = defineScopedRoutine({
  name: 'create_term',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: PaymentTermRoutineRowSchema,
  routineKey: 'catalog.create',
  schema,
});

export const correctPaymentTermRoutine = defineScopedRoutine({
  name: 'correct_term',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: PaymentTermRoutineRowSchema,
  routineKey: 'catalog.correct',
  schema,
});

export const retirePaymentTermRoutine = defineScopedRoutine({
  name: 'retire_term',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: PaymentTermRoutineRowSchema,
  routineKey: 'catalog.retire',
  schema,
});

export const reconcilePaymentTermRoutine = defineScopedRoutine({
  name: 'reconcile_term',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: PaymentTermRoutineRowSchema,
  routineKey: 'catalog.reconcile',
  schema,
});

export const getPaymentTermHistoryRoutine = defineScopedRoutine({
  name: 'get_history',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: PaymentTermRoutineRowSchema,
  routineKey: 'catalog.get-history',
  schema,
});

export const listCurrentPaymentTermsRoutine = defineScopedRoutine({
  name: 'list_current',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'integer' },
    { source: 'input', type: 'timestamptz' },
  ],
  resultSchema: PaymentTermRoutineRowSchema,
  routineKey: 'catalog.list-current',
  schema,
});

export const resolvePaymentTermReferenceRoutine = defineScopedRoutine({
  name: 'resolve_reference',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'timestamptz' },
    { nullable: true, source: 'input', type: 'text' },
  ],
  resultSchema: PaymentTermRoutineRowSchema,
  routineKey: 'catalog.resolve-reference',
  schema,
});

/**
 * One page of every Payment Term of the Tenant, in Payment Term id order after the given id, each
 * with its Legal Entity and current definition (canonical or alias, active, scheduled or retired).
 * It runs only in a tenant-wide transaction: the OntOS Search staff index rebuild reads the owner
 * across every Legal Entity.
 */
export const staffIndexPaymentTermsRoutine = defineScopedRoutine({
  name: 'staff_index_page',
  ownerModuleKey,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({ legal_entity_id: Schema.String, payload: Schema.Unknown }),
  routineKey: 'catalog.staff-index-page',
  schema,
});
