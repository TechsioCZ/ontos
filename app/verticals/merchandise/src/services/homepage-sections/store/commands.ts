// The commands of homepage sections. Each runs under the company's catalog head lock, so the sections it reads are the
// ones it writes over; a section it names must still have the revision the command was prepared from.
import { HOMEPAGE_SECTIONS_MAX } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  HomepageSection,
  HomepageSectionId,
  HomepageSectionSettings,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  ManageHomepageSectionsCommand,
  ManageHomepageSectionsResult,
} from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { DateTime, Effect, Match } from 'effect';
import type { ManageHomepageSectionsError } from '../../../../shared/actions/homepage-sections-contract.ts';
import { MerchandiseNotFound } from '../../../../shared/errors/merchandise-not-found.ts';
import { MerchandisePersistenceUnavailable } from '../../../../shared/errors/merchandise-persistence-unavailable.ts';
import { MerchandiseReferenceIneligible } from '../../../../shared/errors/merchandise-reference-ineligible.ts';
import { MerchandiseRevisionConflict } from '../../../../shared/errors/merchandise-revision-conflict.ts';
import { lockHeadForWrite } from '../../merchandise-store.ts';
import type { MerchandiseDb, MerchandiseStoreFailure, StoreScope } from '../../merchandise-store.ts';
import { deleteHomepageSection, loadHomepageSections, manualVariantsOf, writeHomepageSection } from './sections.ts';
import { loadHomepageSectionVariants } from './variants.ts';

type Command<Tag extends ManageHomepageSectionsCommand['_tag']> = Extract<
  ManageHomepageSectionsCommand,
  { readonly _tag: Tag }
>;
type SectionTarget = Pick<Command<'DeleteHomepageSection'>, 'expectedRevision' | 'sectionId'>;

const stored = <Value>(effect: Effect.Effect<Value, MerchandiseStoreFailure>) =>
  effect.pipe(
    Effect.mapError((cause) =>
      Object.defineProperty(
        new MerchandisePersistenceUnavailable({
          code: 'merchandise_persistence_unavailable',
          reason: 'The homepage sections are temporarily unavailable',
        }),
        'cause',
        { enumerable: false, value: cause },
      ),
    ),
  );
const conflict = () =>
  new MerchandiseRevisionConflict({
    code: 'merchandise_revision_conflict',
    reason: 'The homepage sections changed; refresh before another change',
  });
const ineligible = (reason: string) =>
  new MerchandiseReferenceIneligible({ code: 'merchandise_reference_ineligible', reason });

/** Runs one command in the caller's scoped transaction; a section it adds gets the id `newId`. */
export const applyHomepageSectionsCommand = Effect.fn('HomepageSections.apply')(function* applyHomepageSectionsCommand(
  db: MerchandiseDb,
  scope: StoreScope,
  command: ManageHomepageSectionsCommand,
  newId: HomepageSectionId,
): Effect.fn.Return<ManageHomepageSectionsResult, ManageHomepageSectionsError> {
  yield* stored(lockHeadForWrite(db, scope));
  const sections = yield* stored(loadHomepageSections(db, scope));
  const now = yield* DateTime.now;

  const write = Effect.fn('HomepageSections.write')(function* write(changed: readonly HomepageSection[]) {
    yield* Effect.forEach(changed, (section) => stored(writeHomepageSection(db, scope, section)), { concurrency: 1 });
    return { sections: changed.map(({ active, id, position, revision }) => ({ active, id, position, revision })) };
  });
  const changedTo = (section: HomepageSection, change: Partial<HomepageSection>): HomepageSection => ({
    ...section,
    ...change,
    revision: section.revision + 1,
    updatedAt: now,
  });
  /** The sections that do not stand at their place in `order` yet. */
  const movedTo = (order: readonly HomepageSection[]) =>
    order.flatMap((section, index) =>
      section.position === index + 1 ? [] : [changedTo(section, { position: index + 1 })],
    );
  const targetOf = Effect.fn('HomepageSections.target')(function* targetOf({
    expectedRevision,
    sectionId,
  }: SectionTarget) {
    const section = sections.find(({ id }) => id === sectionId);
    if (section === undefined) {
      return yield* new MerchandiseNotFound({
        code: 'merchandise_not_found',
        reason: 'The homepage section does not exist',
      });
    }
    return section.revision === expectedRevision ? section : yield* conflict();
  });
  const changeTarget = (target: SectionTarget, change: (section: HomepageSection) => Partial<HomepageSection>) =>
    targetOf(target).pipe(Effect.flatMap((section) => write([changedTo(section, change(section))])));
  const requireRoom =
    sections.length < HOMEPAGE_SECTIONS_MAX
      ? Effect.void
      : Effect.fail(ineligible(`A company has at most ${HOMEPAGE_SECTIONS_MAX} homepage sections`));
  /** Only a variant the section did not name before must be in the catalogue: an unavailable one keeps its place. */
  const requireVariants = Effect.fn('HomepageSections.requireVariants')(function* requireVariants(
    settings: HomepageSectionSettings,
    before?: HomepageSectionSettings,
  ) {
    const kept = before === undefined ? [] : manualVariantsOf(before);
    const added = manualVariantsOf(settings).filter(
      ({ productId, variantId }) =>
        !kept.some((variant) => variant.productId === productId && variant.variantId === variantId),
    );
    const found = yield* stored(loadHomepageSectionVariants(db, scope, added));
    return found.length === added.length
      ? undefined
      : yield* ineligible('A selected variant is not in the catalogue of this company');
  });

  return yield* Match.value(command).pipe(
    Match.tagsExhaustive({
      ActivateHomepageSection: (target) => changeTarget(target, () => ({ active: true })),
      CreateHomepageSection: Effect.fn('HomepageSections.create')(function* create({
        active,
        settings,
      }: Command<'CreateHomepageSection'>) {
        yield* requireRoom;
        yield* requireVariants(settings);
        const position = (sections.at(-1)?.position ?? 0) + 1;
        return yield* write([{ active, createdAt: now, id: newId, position, revision: 1, settings, updatedAt: now }]);
      }),
      DeactivateHomepageSection: (target) => changeTarget(target, () => ({ active: false })),
      DeleteHomepageSection: Effect.fn('HomepageSections.delete')(function* remove(
        target: Command<'DeleteHomepageSection'>,
      ) {
        const section = yield* targetOf(target);
        yield* stored(deleteHomepageSection(db, scope, section.id));
        return { sections: [] };
      }),
      DuplicateHomepageSection: Effect.fn('HomepageSections.duplicate')(function* duplicate({
        name,
        ...target
      }: Command<'DuplicateHomepageSection'>) {
        const original = yield* targetOf(target);
        yield* requireRoom;
        const copy: HomepageSection = {
          active: false,
          createdAt: now,
          id: newId,
          position: original.position + 1,
          revision: 1,
          settings: { ...original.settings, name },
          updatedAt: now,
        };
        const later = sections.filter(({ position }) => position > original.position);
        // A gap a deleted section left behind the original takes the copy without moving anything.
        const taken = later.some(({ position }) => position === copy.position);
        return yield* write([
          copy,
          ...(taken ? later.map((section) => changedTo(section, { position: section.position + 1 })) : []),
        ]);
      }),
      EditHomepageSection: Effect.fn('HomepageSections.edit')(function* edit({
        settings,
        ...target
      }: Command<'EditHomepageSection'>) {
        const section = yield* targetOf(target);
        yield* requireVariants(settings, section.settings);
        return yield* write([changedTo(section, { settings })]);
      }),
      ReorderHomepageSections: Effect.fn('HomepageSections.reorder')(function* reorder({
        sectionIds,
      }: Command<'ReorderHomepageSections'>) {
        const order = [...new Set(sectionIds)].flatMap((id) => sections.filter((section) => section.id === id));
        if (order.length !== sections.length || sectionIds.length !== sections.length) {
          return yield* conflict();
        }
        return yield* write(movedTo(order));
      }),
      ScheduleHomepageSection: ({ validity, ...target }) =>
        changeTarget(target, ({ settings }) => ({ settings: { ...settings, validity } })),
    }),
  );
});
