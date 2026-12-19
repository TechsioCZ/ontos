import { Schema } from 'effect';

import { ProductSubjectSchema } from '../../domain/subject.ts';
import { boundedText } from '../../domain/text.ts';
import { BlockIdSchema } from '../block-base.ts';

/** A cell is looked up by its column key, so a key may not name a member every object already has. */
const ColumnKeySchema = BlockIdSchema.check(
  Schema.makeFilter((key) => !Object.hasOwn(Object.prototype, key) || 'Choose another column key'),
);

export const comparisonColumnFields = {
  header: Schema.optionalKey(boundedText(300)),
  key: ColumnKeySchema,
  /** The product the whole column describes. */
  subject: Schema.optionalKey(ProductSubjectSchema),
  unit: Schema.optionalKey(boundedText(1000)),
} as const;

export const comparisonRowFields = <Spans extends Schema.Constraint>(spans: Spans) =>
  ({
    cells: Schema.Record(Schema.String, spans),
    label: Schema.optionalKey(boundedText(300)),
    rowId: BlockIdSchema,
    /** The product the row describes. */
    subject: Schema.optionalKey(ProductSubjectSchema),
    /** The unit of the row's values, for a table whose columns are the products. */
    unit: Schema.optionalKey(boundedText(1000)),
  }) as const;

export const comparisonTableFields = <
  Spans extends Schema.Constraint,
  Column extends Schema.Constraint,
  Row extends Schema.Constraint,
>(
  spans: Spans,
  column: Column,
  row: Row,
) =>
  ({
    caption: Schema.optionalKey(spans),
    columns: Schema.Array(column).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
    /** Rich headers use the same spans and link traversal as body cells. */
    firstRowIsHeader: Schema.optionalKey(Schema.Literal(true)),
    rows: Schema.Array(row).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    type: Schema.Literal('comparisonTable'),
  }) as const;
