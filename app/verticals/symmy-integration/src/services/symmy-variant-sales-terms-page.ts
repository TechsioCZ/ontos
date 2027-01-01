import { Effect, Result, Schema } from 'effect';
import {
  SymmyVariantSalesTermsItemSchema,
  SymmyVariantSalesTermsResponseSchema,
} from '../../shared/apis/symmy-variant-sales-terms.ts';
import { SymmyKeptVariantSalesTermsSchema } from '../../shared/domain/symmy-product-batch.ts';

const decodePage = Schema.decodeUnknownEffect(SymmyVariantSalesTermsResponseSchema);
const decodeTerms = Schema.decodeUnknownResult(SymmyKeptVariantSalesTermsSchema);
/** The rows of a page by what tells whose each is, whatever terms they hold. */
const decodeRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...SymmyVariantSalesTermsItemSchema.fields, salesTerms: Schema.Unknown })),
);

/**
 * The answer for the kept rows of one page. A row whose terms alone are not valid is named as unreadable, and nothing of
 * them is answered: it is neither taken as it is nor left out, which would say that the ERP stated nothing. A row that
 * does not surely say whose it is fails the page. Rows are looked at one by one only once the page does not hold.
 */
export const symmyVariantSalesTermsPage = <Kept>(items: readonly Kept[]) =>
  decodePage({ items }).pipe(
    Effect.catchTag('SchemaError', () =>
      decodeRows(items).pipe(
        Effect.flatMap((rows) =>
          decodePage({
            items: rows.map(({ salesTerms, variantId }, index) =>
              Result.isSuccess(decodeTerms(salesTerms)) ? items[index] : { unreadable: true, variantId },
            ),
          }),
        ),
      ),
    ),
  );
