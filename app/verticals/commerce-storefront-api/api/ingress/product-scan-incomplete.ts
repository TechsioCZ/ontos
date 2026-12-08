import { Schema } from 'effect';

/** The scan budget ended before the page was full or the end of the candidates was reached: there is no page. */
export class ProductScanIncomplete extends Schema.TaggedError<ProductScanIncomplete>()('ProductScanIncomplete', {}) {}
