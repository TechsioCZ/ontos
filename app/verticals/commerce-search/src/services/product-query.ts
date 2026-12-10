import { CoreSearchQueryRuntime } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { tokenizeLexicalText } from '@app/core-runtime/search/lexical/text';
import { representationResourceKey } from '@app/core-runtime/search/representations/contracts';
import { Effect, Option } from 'effect';

import type { CommerceSearchProductHit } from '@app/commerce-search-contracts/domain/identity';
import { productTitleProjection } from '../projection/product-title-identity.ts';
import { productSearchUnavailable } from './guest-admission.ts';
import type { AuthorizedProductTitle } from './product-selection.ts';

const pageSize = 20;

export const queryCurrentProductTitles = Effect.fn('CommerceSearch.queryCurrentProductTitles')(
  function* queryCurrentProductTitles(input: {
    readonly locale: string;
    readonly query: string;
    readonly scope: OperationalScope;
    readonly titles: readonly AuthorizedProductTitle[];
  }) {
    const search = yield* Effect.serviceOption(CoreSearchQueryRuntime);
    if (Option.isNone(search)) {
      return yield* productSearchUnavailable(input.scope, 'QueryRuntimeAbsent');
    }
    const tokens = tokenizeLexicalText(input.query);
    const [head, ...tail] = tokens;
    if (head === undefined) {
      return [];
    }
    const toSlot = ({ surface }: typeof head, index: number) => ({
      alternatives: [{ kind: 'token' as const, text: surface }],
      id: `slot-${index}`,
    });
    const lexicalSlots = [toSlot(head, 0), ...tail.map((token, index) => toSlot(token, index + 1))];
    const page = yield* search.value
      .searchPage(
        {
          lexicalSlots,
          pageSize,
          query: {
            includeArchived: false,
            moduleId: 'commerce.catalog',
            projection: productTitleProjection(input.locale),
            query: input.query,
            resourceType: 'commerce.catalog.product',
            tenantId: input.scope.tenantId,
          },
        },
        input.scope,
        {
          titleEvidence: input.titles.map(({ productRef, revision, title }) => ({
            resourceId: productRef.resourceId,
            sourceRevision: String(revision),
            title,
          })),
        },
      )
      .pipe(
        Effect.catch((error) =>
          productSearchUnavailable(
            input.scope,
            error.code === 'core_search_projection_invalid' ? 'QueryInvalid' : 'QueryProjectionUnavailable',
            error,
          ),
        ),
      );

    const authorized = new Map(input.titles.map((title) => [representationResourceKey(title.productRef), title]));
    const hits: CommerceSearchProductHit[] = [];
    for (const hit of page.hits) {
      const key = representationResourceKey(hit.ref);
      const current = authorized.get(key);
      if (
        current === undefined ||
        hit.archived ||
        hit.sourceRevision !== String(current.revision) ||
        hit.title !== current.title
      ) {
        return yield* productSearchUnavailable(input.scope, 'QueryHitMismatch');
      }
      authorized.delete(key);
      hits.push({ identity: { kind: 'product', productRef: current.productRef }, title: current.title });
    }
    return hits;
  },
);
