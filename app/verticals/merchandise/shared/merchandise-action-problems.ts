import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import type { MerchandiseNotImplemented } from './errors/merchandise-not-implemented.ts';
import { OrderErpConflictCodeSchema } from './errors/merchandise-order-erp-conflict.ts';
import type { MerchandiseOrderErpConflict } from './errors/merchandise-order-erp-conflict.ts';

const problemStatus = {
  conflict: 409,
  notImplemented: 503,
} as const;

export const MerchandiseNotImplementedProblemSchema = makeProblemDetailsSchema(
  'MerchandiseNotImplementedProblem',
  problemStatus.notImplemented,
  {
    code: Schema.Literal('merchandise_not_implemented'),
  },
);

export const mapMerchandiseNotImplementedProblem = (
  _failure: MerchandiseNotImplemented,
): typeof MerchandiseNotImplementedProblemSchema.Type =>
  MerchandiseNotImplementedProblemSchema.make({
    code: 'merchandise_not_implemented',
    detail: 'This merchandise operation is temporarily unavailable.',
    status: problemStatus.notImplemented,
    title: 'Merchandise operation unavailable',
    type: 'urn:ontos:merchandise:not-implemented',
  });

/** An ERP report the order refuses: `code` names the rule, `detail` the rule and the conflicting values. */
export const MerchandiseOrderErpConflictProblemSchema = makeProblemDetailsSchema(
  'MerchandiseOrderErpConflictProblem',
  problemStatus.conflict,
  { code: OrderErpConflictCodeSchema },
);

export const mapMerchandiseOrderErpConflictProblem = (
  failure: MerchandiseOrderErpConflict,
): typeof MerchandiseOrderErpConflictProblemSchema.Type =>
  MerchandiseOrderErpConflictProblemSchema.make({
    code: failure.code,
    detail: failure.reason,
    status: problemStatus.conflict,
    title: 'Order ERP report conflict',
    type: 'https://ontos.dev/problems/order-erp-conflict',
  });
