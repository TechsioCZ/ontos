import { Effect } from 'effect';

import { fixtureType } from '../unit/support/catalog-fixtures.ts';
import { intakeWorld, templateBase } from './intake-world.ts';
import { makeRuntimeDatabase } from './persistence.fixture.ts';
import { domainFor, fictionalDraft } from './template-fixtures.ts';

/**
 * TEST-ONLY world of a message whose approved fictional text carries the document link slot, on native PostgreSQL. The
 * document owner is the LABELLED DOUBLE of the intake world. All copy, documents and links are fictional.
 */

export const LINK_SLOT = 'document_link';

export const documentPolicyOf = (attachment = false) => ({
  attachment: attachment ? { approvalKey: 'fixture.rule.attachment', kind: 'APPROVED' } : { kind: 'NOT_ALLOWED' },
  classification: 'fixture.classification.customer',
  documentOwner: 'fixture.documents',
  link: 'ALLOWED',
  linkSlot: LINK_SLOT,
  recipientScope: 'ORIGINAL_RECIPIENT',
});

const slotsOf = (names: readonly string[]) => names.map((name) => `{{${name}}}`).join(' ');

export const documentType = (overrides: Parameters<typeof fixtureType>[0] = {}) =>
  fixtureType({
    documents: documentPolicyOf(),
    placeholderContract: { placeholders: [{ kind: 'owner-rendered', name: LINK_SLOT, required: false }] },
    ...overrides,
  });

/**
 * Prepares and activates one fictional revision per language whose body carries the link slot, after the slots of another
 * owner the message needs (`required`).
 */
export const activateDocumentText = (
  world: Effect.Success<ReturnType<typeof intakeWorld>>,
  mark: string,
  required: readonly string[] = [],
) =>
  world.database.withPorts(world.tenantId, (templates) =>
    Effect.gen(function* seed() {
      const t = domainFor(templates);
      for (const language of ['cs', 'en'] as const) {
        const prepared = yield* t.prepare(
          fictionalDraft({
            ...templateBase,
            body: `[FICTIONAL TEST COPY] ${mark}: ${slotsOf([...required, LINK_SLOT])}`,
            language,
            optionalPlaceholders: [LINK_SLOT],
            requiredPlaceholders: [...required],
            subject: `[FICTIONAL TEST COPY] ${language}`,
          }),
        );
        yield* t.approve(prepared.revision.revisionId);
      }
    }),
  );

export const documentWorld = Effect.fn('DocumentWorld.setup')(function* setupWorld(
  types: readonly ReturnType<typeof fixtureType>[] = [documentType()],
  recipients: readonly string[] = ['customer-1'],
) {
  const database = yield* makeRuntimeDatabase();
  const world = yield* intakeWorld(database, { recipients, types, withTemplates: false });
  yield* activateDocumentText(world, 'first text');
  return world;
});
