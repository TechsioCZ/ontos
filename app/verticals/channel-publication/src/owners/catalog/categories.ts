import { Effect } from 'effect';

import { CatalogCategoryIdSchema } from '../../feeds/configuration.ts';
import type { CatalogCategoriesPort } from '../../feeds/categories.ts';
import type { CatalogCategoryConfirmationPort } from '../../operations/category-confirmation.ts';
import type { OfferFactRequest } from '../../ports/offer-fact.ts';
import { absent, askCatalogStably, catalogEvidence, catalogSelectionOf, unanswered } from './source.ts';
import type { CatalogSourceAsk } from './source.ts';

/* The Catalog's classification of an offer's Product and the existence of a category (#1732). Neither is changed here. */

export const catalogCategoriesWith = (ask: CatalogSourceAsk): typeof CatalogCategoriesPort.Service => ({
  categoriesOf: Effect.fn('CatalogOwner.categoriesOf')(
    function* categoriesOf(request: OfferFactRequest) {
      const answer = yield* askCatalogStably(ask, {
        kind: 'classify',
        selection: catalogSelectionOf(request.selection),
      });
      if (answer.kind === 'classified') {
        const assignments = answer.assignments.map(({ categoryId, kind }) => ({
          categoryId: CatalogCategoryIdSchema.make(categoryId),
          kind,
        }));
        return {
          _tag: 'Usable' as const,
          evidence: catalogEvidence(answer),
          value: { answeredFor: request, fact: { assignments } },
        };
      }
      if (answer.kind === 'not_found') {
        return absent(answer, 'NOT_FOUND');
      }
      return unanswered(answer);
    },
    Effect.catchTag('Unverifiable', Effect.succeed),
  ),
});

export const catalogCategoryConfirmationWith = (
  ask: CatalogSourceAsk,
): typeof CatalogCategoryConfirmationPort.Service => ({
  confirmCategory: Effect.fn('CatalogOwner.confirmCategory')(
    function* confirmCategory(categoryId: string) {
      const answer = yield* askCatalogStably(ask, { categoryId, kind: 'category' });
      if (answer.kind === 'category_known') {
        return { _tag: 'Usable' as const, evidence: catalogEvidence(answer), value: 'KNOWN' as const };
      }
      if (answer.kind === 'not_found') {
        return absent(answer, 'NOT_FOUND');
      }
      return unanswered(answer);
    },
    Effect.catchTag('Unverifiable', Effect.succeed),
  ),
});
