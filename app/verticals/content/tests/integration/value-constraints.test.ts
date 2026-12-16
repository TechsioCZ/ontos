import { ContentInternalNameSchema } from '@app/content-contracts/content';
import { ExternalHostSchema } from '@app/content-contracts/external-url';
import { ContentLanguageSchema } from '@app/content-contracts/language';
import { ContentScopeSchema } from '@app/content-contracts/scope';
import { ProductSubjectSchema, subjectKeyOf } from '@app/content-contracts/subject';
import { UseKeySchema } from '@app/content-contracts/use';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { contentVariants, contents, externalHosts, useSelections } from '../../src/database/schema.ts';
import { makeContentDatabase, nativeServices, nextId, principalId } from '../support/persistence.fixture.ts';

const longLabel = `${'a'.repeat(63)}.`;

describe('published value schemas against the Content constraints', () => {
  it.live('stores the longest and least ordinary values the schemas accept', () =>
    Effect.gen(function* acceptedValues() {
      const database = yield* makeContentDatabase();
      const tenantId = yield* nextId;
      const contentId = yield* nextId;
      const variantId = yield* nextId;
      const internalName = yield* Schema.decodeEffect(ContentInternalNameSchema)('ř'.repeat(300));
      const language = yield* Schema.decodeEffect(ContentLanguageSchema)(`en-x-${'abcdefgh-'.repeat(6)}abcde`);
      const scope = yield* Schema.decodeUnknownEffect(ContentScopeSchema)({
        channel: 'B2B',
        kind: 'STOREFRONT',
        storefrontAppId: 'a'.repeat(100),
      });
      const subject = yield* Schema.decodeUnknownEffect(ProductSubjectSchema)({
        moduleId: 'commerce.catalog',
        resourceId: yield* nextId,
        resourceType: 'commerce.catalog.product-category',
        tenantId,
      });
      const useKey = yield* Schema.decodeEffect(UseKeySchema)('a'.repeat(120));
      const hosts = yield* Effect.forEach(
        [
          `${longLabel.repeat(3)}${'b'.repeat(61)}`,
          'Bücher.Example.',
          'under_score.example',
          'localhost',
          'a-.example',
        ],
        (host) => Schema.decodeEffect(ExternalHostSchema)(host),
      );
      expect(scope.kind).toBe('STOREFRONT');
      const storefront = scope.kind === 'STOREFRONT' ? scope : expect.unreachable('not a Storefront scope');
      const scopeColumns = {
        channel: storefront.channel,
        language,
        storefrontAppId: storefront.storefrontAppId,
        tenantId,
      };

      yield* database.inTenant(tenantId, (transaction) =>
        Effect.gen(function* write() {
          yield* transaction.insert(contents).values({
            createdByPrincipalId: principalId,
            id: contentId,
            internalName,
            kind: 'MARKETING_COPY',
            subject: { ...subject },
            subjectKey: subjectKeyOf(subject),
            tenantId,
          });
          yield* transaction
            .insert(contentVariants)
            .values({ ...scopeColumns, contentId, id: variantId, scopeKind: storefront.kind });
          yield* transaction.insert(useSelections).values({
            ...scopeColumns,
            choice: 'VARIANT',
            storefrontApplicationId: yield* nextId,
            subjectKey: subjectKeyOf(subject),
            targetKind: storefront.kind,
            useKey,
            variantId,
          });
          yield* transaction.insert(externalHosts).values(hosts.map((host) => ({ allowed: true, host, tenantId })));
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(nativeServices)),
  );
});
