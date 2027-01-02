import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import type { AccessCatalogModule } from '../../authorization/access-declaration.ts';
import { releaseRefusal } from './errors.ts';
import type { AccessCatalogReleaseError } from './errors.ts';
import { collectAccessCatalog } from '../../authorization/access-declaration.ts';
import { projectPublishedCatalog } from '../changes/publication.ts';
import type { PublishedDescriptorInput } from '../changes/publication.ts';
import type { CatalogDigest, CatalogSnapshotId, ModuleKey } from '../ids.ts';
import { CatalogDigestSchema, CatalogSnapshotIdSchema } from '../ids.ts';
import type { CatalogRetirement, CatalogSnapshot, CatalogSnapshotEntry } from '../model.ts';
import { ACCESS_MODEL_PARSE_OPTIONS, CatalogSnapshotSchema } from '../model.ts';
import { stableUuid } from './stable-id.ts';

/*
 * The one builder of a release catalog (O1, O67-Q7). PostgreSQL holds the release and every role
 * revision pins it. The process root supplies precisely the approved Composition's declarations.
 * Tenant installation affects use, never global membership. Later capabilities arrive through
 * Novinky and an explicit adoption, never by rebuilding an existing pin.
 *
 * The identity of a release is its content: entry order, digest and identifier all derive from the
 * snapshot entries, so building the same declarations twice yields the same release instead of a
 * second one, and a retried publication writes nothing (D3).
 */

export interface BuildAccessCatalogReleaseInput {
  /** Optional bootstrap context, never a filter on the global release. */
  readonly installedModuleKeys?: readonly ModuleKey[];
  /** Every module the running composition declares, installed or not. */
  readonly modules: readonly AccessCatalogModule[];
  /** The instant the release is published at; Core mints it, the builder never reads a clock. */
  readonly publishedAt: Date;
  /** The capabilities the release retires; none for a tenant's initial release. */
  readonly retired?: readonly CatalogRetirement[];
}

const compareText = (left: string, right: string): number => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

/** The separator is outside every vocabulary of the release, so no field can forge a line. */
const FIELD_SEPARATOR = '\u001F';
const LINE_SEPARATOR = '\n';

/**
 * One entry as exactly the fields the model stores, in a fixed order. Lineage is part of a release
 * (D11), so a rename or a split changes the digest and therefore the release identity.
 */
const EncodingSchema = Schema.Literals(['canonical', 'ordered', 'beforeFields']);
type Encoding = typeof EncodingSchema.Type;

const entryLine = (entry: CatalogSnapshotEntry, encoding: Encoding): string =>
  [
    entry.key,
    entry.kind,
    entry.moduleKey,
    entry.risk,
    entry.placement.group,
    entry.placement.level,
    (encoding === 'canonical' ? entry.modes.toSorted(compareText) : entry.modes).join(','),
    (encoding === 'canonical' ? entry.selectors.toSorted(compareText) : entry.selectors).join(','),
    entry.ephemeral === true ? 'ephemeral' : '',
    entry.fieldClass ?? '',
    entry.amountInput ?? '',
    entry.parentKey ?? '',
    ...(encoding === 'beforeFields' ? [] : [[...(entry.fields ?? [])].toSorted(compareText).join(',')]),
    [...(entry.lineage?.renamedFrom ?? [])].toSorted(compareText).join(','),
    entry.lineage?.splitFrom ?? '',
    ...(entry.meaningVersion === undefined ? [] : [entry.meaningVersion]),
    // Appended only when present, so a release stored before the fact existed keeps its digest. `=` is
    // outside the meaning-version alphabet, so neither optional segment can read as the other.
    ...(entry.searchAliasesRecorded === undefined ? [] : ['searchAliases=recorded']),
    ...(entry.admitsAdminSurface === undefined ? [] : [`admitsAdminSurface=${entry.admitsAdminSurface}`]),
    ...(entry.explicitGrantOnly === undefined ? [] : ['explicitGrantOnly=true']),
  ].join(FIELD_SEPARATOR);

/** The canonical text of a release: what its digest is computed over, and nothing else. */
const encodedLines = (entries: readonly CatalogSnapshotEntry[], encoding: Encoding): readonly string[] =>
  [...entries].toSorted((left, right) => compareText(left.key, right.key)).map((entry) => entryLine(entry, encoding));

export const catalogReleaseLines = (entries: readonly CatalogSnapshotEntry[]): readonly string[] =>
  encodedLines(entries, 'canonical');

const digestOfLines = (lines: readonly string[], supersedes?: CatalogDigest): CatalogDigest => {
  const identity = supersedes === undefined ? lines : [...lines, `supersedes${FIELD_SEPARATOR}${supersedes}`];
  return CatalogDigestSchema.make(Hex.encode(sha256(utf8ToBytes(identity.join(LINE_SEPARATOR)))));
};

/** A retirement is part of the release too, after every entry; a release that retires nothing keeps its old text. */
const retirementLines = (retired: readonly CatalogRetirement[]): readonly string[] =>
  [...retired]
    .toSorted((left, right) => compareText(left.key, right.key))
    .map(({ key, moduleKey, reason, retiredIn }) =>
      ['retired', key, moduleKey, reason, retiredIn].join(FIELD_SEPARATOR),
    );

/**
 * The release identity: SHA-256 over the canonical text of its entries and retirements. Content that returns to an
 * earlier release is a new release that names what it supersedes, so a release is never reverted to.
 */
export const catalogReleaseDigest = (
  entries: readonly CatalogSnapshotEntry[],
  supersedes?: CatalogDigest,
  retired: readonly CatalogRetirement[] = [],
): CatalogDigest => digestOfLines([...catalogReleaseLines(entries), ...retirementLines(retired)], supersedes);

/**
 * The release identifier is its digest, so the same content is the same release. A retried
 * publication then resolves to the row that already exists instead of failing as a second release.
 */
export const catalogReleaseId = (digest: CatalogDigest): CatalogSnapshotId =>
  CatalogSnapshotIdSchema.make(stableUuid(`ontos.access.catalog-release:${digest}`));

/**
 * A release as the store reads it. `entries` are as reviewed; `publishedEntries` are the stored rows where
 * they differ, which is where an operator recorded the field paths of a release published without them.
 */
export type StoredRelease = CatalogSnapshot & { readonly publishedEntries?: readonly CatalogSnapshotEntry[] };

/** The entries the release's identity was computed over. */
export const publishedEntriesOf = (release: StoredRelease): readonly CatalogSnapshotEntry[] =>
  release.publishedEntries ?? release.entries;

// Compare the persisted identity with the actual rows, including both immutable historical
// encodings. Never drop a modern path or meaning marker to make a legacy digest fit.
export const verifiedRelease = (release: StoredRelease, previous?: CatalogSnapshot): boolean => {
  if (release.id !== catalogReleaseId(release.digest)) {
    return false;
  }
  const entries = publishedEntriesOf(release);
  const matches = (encoding: Encoding) => {
    const lines = [...encodedLines(entries, encoding), ...retirementLines(release.retired ?? [])];
    return (
      digestOfLines(lines) === release.digest ||
      (previous !== undefined &&
        encoding !== 'beforeFields' &&
        digestOfLines(lines, previous.digest) === release.digest)
    );
  };
  return (
    matches('canonical') ||
    (entries.every(
      (entry) =>
        entry.meaningVersion === undefined &&
        entry.searchAliasesRecorded === undefined &&
        entry.admitsAdminSurface === undefined &&
        entry.explicitGrantOnly === undefined,
    ) &&
      (matches('ordered') ||
        // The demo trunk published releases without field paths that already retire capabilities, so a
        // release without fields is checked in that encoding whatever it retires.
        (entries.every((entry) => entry.fields === undefined) && matches('beforeFields'))))
  );
};

/**
 * Whether these declarations produced a release published before releases recorded `fields`. Its digest
 * covers everything about an entry except those paths, so the declarations have to reproduce all of it. The
 * demo trunk retired capabilities before releases carried fields; such a release's own retirements are part
 * of its digest, as `verifiedRelease` reads them, and the declarations still have to reproduce every entry.
 */
export const publishedBeforeFields = (release: StoredRelease, declared: readonly CatalogSnapshotEntry[]): boolean => {
  const entries = publishedEntriesOf(release);
  if (entries.some((entry) => entry.fields !== undefined)) {
    return false;
  }
  const moduleKeys = new Set<string>(entries.map(({ moduleKey }) => moduleKey));
  // The build that published it could not know the facts a current compile adds.
  const asPublished = declared.flatMap(({ admitsAdminSurface: _page, searchAliasesRecorded: _alias, ...entry }) =>
    moduleKeys.has(entry.moduleKey) ? [entry] : [],
  );
  return (
    digestOfLines([...encodedLines(asPublished, 'beforeFields'), ...retirementLines(release.retired ?? [])]) ===
    release.digest
  );
};

const publishedInputs = (input: BuildAccessCatalogReleaseInput): readonly PublishedDescriptorInput[] => {
  const descriptors: PublishedDescriptorInput[] = [];
  for (const module of input.modules) {
    for (const descriptor of module.descriptors) {
      const { accessDeclaration } = descriptor;
      if (accessDeclaration === undefined) {
        // Field groups require the descriptor's own declaration (O58), so a carrier without one
        // contributes nothing at all and is refused at definition time elsewhere.
        continue;
      }
      descriptors.push({ declaration: accessDeclaration, moduleId: module.moduleId, published: true });
      for (const group of descriptor.accessFieldGroups ?? []) {
        // A field group is its own catalog entry and follows its descriptor's publication (O58); it
        // names the declaration its access rides, so the release answers the parent read itself (O87).
        descriptors.push({
          declaration: group,
          fields: group.fields,
          moduleId: module.moduleId,
          parentKey: accessDeclaration.key,
          published: true,
        });
      }
    }
  }
  return descriptors;
};

/**
 * Builds the release of the approved modules' declarations. Collection validates the declarations
 * themselves (key ownership, module identity, lineage), the publication gate validates the catalog
 * entries, and the model validates the snapshot they form. Nothing is published until all three
 * accept it, so a broken declaration can never reach a role editor or a role revision.
 */
export const buildAccessCatalogRelease = (
  input: BuildAccessCatalogReleaseInput,
): Result.Result<CatalogSnapshot, AccessCatalogReleaseError> => {
  const collected = collectAccessCatalog(input.modules);
  if (Result.isFailure(collected)) {
    return Result.fail(
      releaseRefusal(
        'access_catalog_release_declarations_refused',
        `${collected.failure.moduleId}: ${collected.failure.reason}`,
      ),
    );
  }
  const published = projectPublishedCatalog(publishedInputs(input));
  if (Result.isFailure(published)) {
    return Result.fail(
      releaseRefusal(
        'access_catalog_release_declarations_refused',
        `${published.failure.code}: ${published.failure.reason}`,
      ),
    );
  }
  // A marked module's registrations were checked against its field read groups when its manifest was
  // defined, so the release can attest that no Search alias of it lives outside those paths.
  const unchecked = new Set<string>(
    input.modules.flatMap(({ moduleId, searchAliasesRecorded }) => (searchAliasesRecorded === true ? [] : [moduleId])),
  );
  const entries = published.success.entries.map((entry) =>
    entry.kind === 'field_read' && !unchecked.has(entry.moduleKey)
      ? { ...entry, searchAliasesRecorded: true as const }
      : entry,
  );
  const retired = input.retired ?? [];
  const digest = catalogReleaseDigest(entries, undefined, retired);
  const release = { digest, entries, id: catalogReleaseId(digest), publishedAt: input.publishedAt };
  // A release that retires nothing carries no retirement field, as every release before retirements existed.
  const snapshot = Schema.decodeResult(
    CatalogSnapshotSchema,
    ACCESS_MODEL_PARSE_OPTIONS,
  )(retired.length === 0 ? release : { ...release, retired });
  return Result.isSuccess(snapshot)
    ? Result.succeed(snapshot.success)
    : Result.fail(
        releaseRefusal(
          'access_catalog_release_snapshot_refused',
          `the release entries are not a snapshot: ${snapshot.failure.message}`,
        ),
      );
};
