import { expect } from 'e2e';
import { Effect } from 'effect';

import { akrosDemoLegalEntityId } from '../../../../scripts/demo/fixture-ids.mts';
import { TemplateRevisionListResponseSchema } from '../../../../verticals/communications/shared/apis/template-revision-list.ts';
import type { TemplateRevisionListRequest } from '../../../../verticals/communications/shared/apis/template-revision-list.ts';
import { demoRuntime } from '../support/demo/demo-runtime.ts';
import { operatorTest } from '../support/demo/operator-api.ts';
import type { OperatorRead } from '../support/demo/operator-api.ts';

const messageType = 'commerce.customer-context.portal-auth.verify-email-message';
const fixtureReason = 'Local demo: Akros workshop fixtures v1';
const companyScope = { kind: 'legal-entity', legalEntityId: akrosDemoLegalEntityId };
const verificationDrafts = [
  { digest: 'ada39fc70e202e9916c91fe422f32dcbdc068dcdd951f5ad56906ffe4e1287e8', language: 'cs' },
  { digest: '6fbe6883420b43d53ac2399c77d5e0ee201b9bf7293f191f66a8c934d4eb4958', language: 'en' },
];

type VerificationDraft = (typeof verificationDrafts)[number];

const hasDraft = async (
  read: OperatorRead,
  { digest, language }: VerificationDraft,
  cursor?: TemplateRevisionListRequest['cursor'],
): Promise<boolean> => {
  const page = await read(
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
  return await (page.nextCursor !== undefined && hasDraft(read, { digest, language }, page.nextCursor));
};

operatorTest('Communications retains the Czech and English verification copy as inactive company drafts', (operator) =>
  Effect.promise(async () => {
    const company = await demoRuntime.runPromise(operator.scope('company'));
    const prepared = await Promise.all(verificationDrafts.map(async (draft) => await hasDraft(company, draft)));
    expect(prepared, 'The local commerce fixtures prepared both verification drafts').toEqual([true, true]);
  }),
);
