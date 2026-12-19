import { Result, Schema } from 'effect';

import { RepresentationLocatorSchema } from './contracts.ts';
import type { RepresentationLocator } from './contracts.ts';

const offsetUnit = 'utf16_code_unit';
const position = Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 }));

type FragmentLocus = Extract<RepresentationLocator, { readonly kind: 'text_span' | 'csv_cell' | 'html_text' }>;
type FragmentLocusInput =
  | Omit<Extract<FragmentLocus, { kind: 'text_span' }>, 'offsetUnit'>
  | Omit<Extract<FragmentLocus, { kind: 'html_text' }>, 'offsetUnit'>
  | Omit<Extract<FragmentLocus, { kind: 'csv_cell' }>, 'offsetUnit'>;

/**
 * Half-open offsets into the original decoded source, before unquoting, decoding entities or removing a BOM.
 * CSV record and column are zero-based; quoted newlines do not advance the record.
 * HTML element@N names the opening '<' at offset N; document denotes text outside an explicit element.
 */
export const representationFragmentLocus = (locus: FragmentLocusInput): FragmentLocus => {
  const candidate: FragmentLocus = { ...locus, offsetUnit };
  Result.getOrThrow(
    Schema.decodeUnknownResult(RepresentationLocatorSchema, { errors: 'all', onExcessProperty: 'error' })(candidate),
  );
  return candidate;
};

/** Parsing can establish the cell start without establishing its end or its value. */
export const MalformedCsvCellLocusSchema = Schema.Struct({
  column: position,
  kind: Schema.Literal('csv_cell_start'),
  offsetUnit: Schema.Literal(offsetUnit),
  record: position,
  start: position,
});
export type MalformedCsvCellLocus = typeof MalformedCsvCellLocusSchema.Type;

export const malformedCsvCellLocus = (
  cell: Pick<MalformedCsvCellLocus, 'column' | 'record' | 'start'>,
): MalformedCsvCellLocus => ({
  ...cell,
  kind: 'csv_cell_start',
  offsetUnit,
});

export class MalformedCsvCell extends Schema.TaggedError<MalformedCsvCell>()('MalformedCsvCell', {
  locus: MalformedCsvCellLocusSchema,
}) {}
