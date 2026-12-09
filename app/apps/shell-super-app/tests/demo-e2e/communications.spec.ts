import { expect } from '@playwright/test';
import { akrosDemoLegalEntityId } from '../../../../scripts/demo/fixture-ids.mts';
import { TemplateRevisionListResponseSchema } from '../../../../verticals/communications/shared/apis/template-revision-list.ts';
import type { TemplateRevisionListRequest } from '../../../../verticals/communications/shared/apis/template-revision-list.ts';
import { demoApiTest } from './operator-api';

const messageType = 'commerce.customer-context.portal-auth.verify-email-message';
const fixtureReason = 'Local demo: Akros workshop fixtures v1';
const companyScope = { kind: 'legal-entity', legalEntityId: akrosDemoLegalEntityId };
const verificationDrafts = [
  { digest: 'ada39fc70e202e9916c91fe422f32dcbdc068dcdd951f5ad56906ffe4e1287e8', language: 'cs' },
  { digest: '6fbe6883420b43d53ac2399c77d5e0ee201b9bf7293f191f66a8c934d4eb4958', language: 'en' },
];

demoApiTest(
  'Communications retains the Czech and English verification copy as inactive company drafts',
  async ({ demoRuntime, operator }) => {
    const company = await demoRuntime.runPromise(operator.scope('company'));
    await Promise.all(
      verificationDrafts.map(async ({ digest, language }) => {
        const findDraft = async (cursor?: TemplateRevisionListRequest['cursor']): Promise<boolean> => {
          const page = await company(
            'communications',
            'template-revision-list',
            { cursor, language, messageType },
            TemplateRevisionListResponseSchema,
          );
          expect(page.scope).toEqual(companyScope);
          const draft = page.items.find(
            ({ contentDigest, preparedReason }) => contentDigest === digest && preparedReason === fixtureReason,
          );
          if (draft) {
            expect(draft).toMatchObject({
              activations: [],
              identity: { channel: 'email', language, messageType, scope: companyScope },
              lifecycleState: 'draft',
              requiredPlaceholders: ['verification_link'],
            });
            return true;
          }
          return await (page.nextCursor !== undefined && findDraft(page.nextCursor));
        };
        const matched = await findDraft();
        expect(matched, `${language} verification draft was prepared by the local commerce fixtures`).toBe(true);
      }),
    );
  },
);
