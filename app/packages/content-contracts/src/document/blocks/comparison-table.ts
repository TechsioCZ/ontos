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

interface KeyedTable {
  readonly columns: readonly { readonly key: string }[];
  readonly rows: readonly { readonly cells: object; readonly rowId: string }[];
}

const areUnique = (values: readonly string[]): boolean => new Set(values).size === values.length;

/** Headers, units and row bindings stay attributable: no key is shared and every cell has its column. */
export const isCoherentTable = Schema.makeFilter(({ columns, rows }: KeyedTable) => {
  const keys = columns.map((column) => column.key);
  const known = new Set(keys);
  return (
    (areUnique(keys) &&
      areUnique(rows.map((row) => row.rowId)) &&
      rows.every((row) => Object.keys(row.cells).every((key) => known.has(key)))) ||
    'Column keys and row ids must be unique and every cell must belong to a column'
  );
});
