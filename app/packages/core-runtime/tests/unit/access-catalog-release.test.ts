import { DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type {
  AccessCatalogDescriptor,
  AccessCatalogModule,
  AccessDeclarationInput,
  AccessFieldGroupInput,
} from '../../src/authorization/access-declaration.ts';
import {
  buildAccessCatalogRelease,
  catalogReleaseDigest,
  catalogReleaseId,
  catalogReleaseLines,
  publishedBeforeFields,
  verifiedRelease,
} from '../../src/access/catalog/release.ts';
import {
  PRE_FIELDS_DECLARATIONS,
  PRE_FIELDS_RELEASE,
  PRE_FIELDS_RETIRING_RELEASE,
} from '../fixtures/pre-fields-release.ts';
import { projectPublishedCatalog } from '../../src/access/changes/publication.ts';
import {
  ACCESS_MODEL_PARSE_OPTIONS,
  CatalogSnapshotEntrySchema,
  CatalogSnapshotSchema,
  StoredCatalogSnapshotSchema,
} from '../../src/access/model.ts';
import type { CatalogSnapshotEntry } from '../../src/access/model.ts';
import type { AccessCatalogReleaseError } from '../../src/access/catalog/errors.ts';
import { AccessCatalogModulesSchema } from '../../src/access/catalog/module-schema.ts';
import { CapabilityKeySchema, ModuleKeySchema } from '../../src/access/ids.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';

/*
 * The release builder is the one place a declaration becomes configurable (O1, O67-Q7). It is pure, so this
 * suite holds it to its three promises: the whole approved composition enters the release, the
 * release identity is its content, and a declaration Core would refuse never reaches a role editor.
 */
const publishedAt = DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-03T09:00:00Z'));

const actionEntrypoint = (moduleKey: string, key: string) =>
  defineTenantModuleEntrypoint({
    access: 'write',
    authorization: { kind: 'protected' },
    entrypointKey: key,
    moduleKey,
    role: 'action',
  });
const readEntrypoint = (moduleKey: string, key: string) =>
  defineTenantModuleEntrypoint({
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: key,
    moduleKey,
    role: 'api',
  });

const declarationOf = (
  entrypoint: AccessCatalogDescriptor['entrypoint'],
  input: AccessDeclarationInput,
): AccessCatalogDescriptor => ({ accessDeclaration: input, entrypoint });

const readDeclaration = (key: string, overrides: Partial<AccessDeclarationInput> = {}): AccessDeclarationInput => ({
  key,
  kind: 'read',
  modes: ['run'],
  placement: { group: 'invoices', level: 'basic' },
  risk: 'routine',
  selectors: [],
  ...overrides,
});

const voidDeclaration = (key: string, overrides: Partial<AccessDeclarationInput> = {}): AccessDeclarationInput => ({
  key,
  kind: 'action',
  modes: ['run', 'propose', 'approve'],
  placement: { group: 'invoices', level: 'manage' },
  risk: 'critical',
  selectors: [],
  ...overrides,
});

const marginsGroup = (key: string): AccessFieldGroupInput => ({
  fieldClass: 'margins',
  fields: ['margins.gross'],
  key,
  kind: 'field_read',
  modes: ['run'],
  placement: { group: 'invoices', level: 'extended' },
  risk: 'sensitive',
  selectors: [],
});

/** One module of the composition. */
const moduleOf = (moduleKey: string, descriptors: readonly AccessCatalogDescriptor[]): AccessCatalogModule => ({
  descriptors,
  moduleId: moduleKey,
});

const listDescriptor = declarationOf(
  readEntrypoint('billing.invoices', 'billing.invoices.invoice.list'),
  readDeclaration('billing.invoices.invoice.list'),
);
const voidDescriptor = declarationOf(
  actionEntrypoint('billing.invoices', 'billing.invoices.invoice.void'),
  voidDeclaration('billing.invoices.invoice.void'),
);
const detailDescriptor: AccessCatalogDescriptor = {
  accessDeclaration: readDeclaration('billing.invoices.invoice.detail'),
  accessFieldGroups: [marginsGroup('billing.invoices.invoice.detail.margins')],
  entrypoint: readEntrypoint('billing.invoices', 'billing.invoices.invoice.detail'),
};
const invoicesModule = moduleOf('billing.invoices', [listDescriptor, voidDescriptor, detailDescriptor]);
const partiesModule = moduleOf('party.registry', [
  declarationOf(
    readEntrypoint('party.registry', 'party.registry.party.list'),
    readDeclaration('party.registry.party.list'),
  ),
]);

const releaseOf = (input: {
  readonly installedModuleKeys: readonly string[];
  readonly modules: readonly AccessCatalogModule[];
}) =>
  buildAccessCatalogRelease({
    installedModuleKeys: input.installedModuleKeys.map((moduleKey) => ModuleKeySchema.make(moduleKey)),
    modules: input.modules,
    publishedAt,
  });

/** One declaration through the publication gate alone, so the entry rules are proven on their own. */
const publishedEntryOf = (declaration: AccessDeclarationInput) =>
  Result.getOrThrow(projectPublishedCatalog([{ declaration, moduleId: 'billing.invoices', published: true }]));

const refusalOf = (input: {
  readonly installedModuleKeys: readonly string[];
  readonly modules: readonly AccessCatalogModule[];
}): AccessCatalogReleaseError | undefined => {
  const built = releaseOf(input);
  return Result.isFailure(built) ? built.failure : undefined;
};

it.effect('publishes the whole approved composition independently of the first tenant', () =>
  Effect.sync(() => {
    const release = Result.getOrThrow(
      releaseOf({ installedModuleKeys: ['billing.invoices'], modules: [invoicesModule, partiesModule] }),
    );
    // Field groups have their own entries.
    expect(release.entries.map(({ key }) => key)).toEqual([
      'billing.invoices.invoice.detail',
      'billing.invoices.invoice.detail.margins',
      'billing.invoices.invoice.list',
      'billing.invoices.invoice.void',
      'party.registry.party.list',
    ]);
    expect(release.publishedAt).toEqual(publishedAt);
    const opposite = Result.getOrThrow(
      releaseOf({ installedModuleKeys: ['party.registry'], modules: [partiesModule, invoicesModule] }),
    );
    expect(opposite).toEqual(release);
    expect(release.entries.find(({ key }) => key === 'billing.invoices.invoice.void')?.risk).toBe('critical');
    expect(release.entries.find(({ key }) => key === 'billing.invoices.invoice.void')?.modes).toEqual([
      'run',
      'propose',
      'approve',
    ]);
    expect(release.entries.find(({ key }) => key === 'billing.invoices.invoice.detail.margins')?.fieldClass).toBe(
      'margins',
    );
  }),
);

it.effect('makes the release identity its content, so an unchanged catalog is the same release', () =>
  Effect.sync(() => {
    const first = Result.getOrThrow(
      releaseOf({ installedModuleKeys: ['billing.invoices'], modules: [invoicesModule, partiesModule] }),
    );
    // Declaration order inside a module and the order of the modules themselves are not content.
    const reordered = Result.getOrThrow(
      releaseOf({
        installedModuleKeys: ['billing.invoices'],
        modules: [moduleOf('billing.invoices', [detailDescriptor, listDescriptor, voidDescriptor]), partiesModule],
      }),
    );
    expect(reordered.digest).toBe(first.digest);
    expect(reordered.id).toBe(first.id);
    expect(catalogReleaseLines(reordered.entries)).toEqual(catalogReleaseLines(first.entries));

    const reversed = first.entries.map((entry) =>
      Schema.decodeUnknownSync(CatalogSnapshotEntrySchema)({
        ...entry,
        modes: entry.modes.toReversed(),
        selectors: entry.selectors.toReversed(),
      }),
    );
    expect(catalogReleaseDigest(reversed)).toBe(first.digest);

    // A wider risk, another selector, another mode and a rename are all content.
    const reRisked = Result.getOrThrow(
      releaseOf({
        installedModuleKeys: ['billing.invoices'],
        modules: [
          moduleOf('billing.invoices', [
            declarationOf(
              readEntrypoint('billing.invoices', 'billing.invoices.invoice.list'),
              readDeclaration('billing.invoices.invoice.list', { risk: 'sensitive' }),
            ),
            voidDescriptor,
            detailDescriptor,
          ]),
        ],
      }),
    );
    expect(reRisked.digest).not.toBe(first.digest);
    expect(verifiedRelease(first)).toBe(true);
    expect(verifiedRelease({ ...first, entries: reRisked.entries })).toBe(false);
    expect(reRisked.id).not.toBe(first.id);
    expect(catalogReleaseDigest(reRisked.entries)).toBe(reRisked.digest);
  }),
);

it.effect('refuses a release the declarations cannot form, and names the module that refused it', () =>
  Effect.sync(() => {
    // A field group without its own declaration is not a catalog entry (O58).
    const groupWithoutParent = refusalOf({
      installedModuleKeys: ['billing.invoices'],
      modules: [
        moduleOf('billing.invoices', [
          {
            accessFieldGroups: [marginsGroup('billing.invoices.invoice.orphan.margins')],
            entrypoint: readEntrypoint('billing.invoices', 'billing.invoices.invoice.orphan'),
          },
        ]),
      ],
    });
    expect(groupWithoutParent?.code).toBe('access_catalog_release_declarations_refused');

    // A capability key that borrows another module's prefix is refused, never published under it (O27).
    const foreignKey = refusalOf({
      installedModuleKeys: ['billing.invoices'],
      modules: [
        moduleOf('billing.invoices', [
          declarationOf(
            readEntrypoint('billing.invoices', 'billing.invoices.invoice.foreign'),
            readDeclaration('party.registry.party.list'),
          ),
        ]),
      ],
    });
    expect(foreignKey?.code).toBe('access_catalog_release_declarations_refused');

    // A classification the declaration contract refuses is a definition error here too (O5).
    const suspiciousModes = refusalOf({
      installedModuleKeys: ['billing.invoices'],
      modules: [
        moduleOf('billing.invoices', [
          declarationOf(
            actionEntrypoint('billing.invoices', 'billing.invoices.invoice.stamp'),
            voidDeclaration('billing.invoices.invoice.stamp', { modes: ['approve'] }),
          ),
        ]),
      ],
    });
    expect(suspiciousModes?.code).toBe('access_catalog_release_declarations_refused');
  }),
);

it.effect('refuses an invalid approved declaration even before installation', () =>
  Effect.sync(() => {
    const brokenNeighbour = moduleOf('party.registry', [
      declarationOf(
        readEntrypoint('party.registry', 'party.registry.party.list'),
        readDeclaration('billing.invoices.invoice.list'),
      ),
    ]);
    expect(
      refusalOf({ installedModuleKeys: ['billing.invoices'], modules: [invoicesModule, brokenNeighbour] })?.code,
    ).toBe('access_catalog_release_declarations_refused');
    expect(
      refusalOf({
        installedModuleKeys: ['billing.invoices', 'party.registry'],
        modules: [invoicesModule, brokenNeighbour],
      })?.code,
    ).toBe('access_catalog_release_declarations_refused');
  }),
);

it.effect('names the parent capability of every field group the release publishes (O87)', () =>
  Effect.gen(function* namesFieldGroupParents() {
    const release = Result.getOrThrow(
      releaseOf({ installedModuleKeys: ['billing.invoices'], modules: [invoicesModule] }),
    );
    const group = release.entries.find(({ key }) => key === 'billing.invoices.invoice.detail.margins');
    expect(group).toBeDefined();
    if (group === undefined) {
      return;
    }
    // The group names the read its access rides, so "Proč?" and Novinky decide the parent read from the
    // released catalog itself and never from a caller (O74, O87).
    expect(group?.parentKey).toBe('billing.invoices.invoice.detail');
    // Nothing else names a parent: a capability that is not a field group declares none.
    expect(release.entries.filter(({ parentKey }) => parentKey !== undefined).map(({ key }) => key)).toEqual([
      'billing.invoices.invoice.detail.margins',
    ]);
    // The parent of the release is itself an entry of the same release, so the answer is always local.
    expect(release.entries.some(({ key }) => key === group?.parentKey)).toBe(true);

    // Negative control: a field group published without its parent is refused, not silently orphaned.
    const orphan = projectPublishedCatalog([
      {
        declaration: marginsGroup('billing.invoices.invoice.detail.margins'),
        moduleId: 'billing.invoices',
        published: true,
      },
    ]);
    expect(Result.isFailure(orphan)).toBe(true);
    // And a capability that is not a field group may not name a parent at all.
    const foreignParent = projectPublishedCatalog([
      {
        declaration: readDeclaration('billing.invoices.invoice.list'),
        moduleId: 'billing.invoices',
        parentKey: 'billing.invoices.invoice.detail',
        published: true,
      },
    ]);
    expect(Result.isFailure(foreignParent)).toBe(true);

    // The parent survives the encode the catalog store persists (`entry_json`), so a released snapshot
    // read back from the database still answers the parent read itself (O87).
    const storedEntry = Schema.fromJsonString(CatalogSnapshotEntrySchema);
    const persisted = yield* Schema.encodeEffect(storedEntry)(group);
    const reloaded = yield* Schema.decodeEffect(storedEntry)(persisted);
    expect(reloaded.parentKey).toBe('billing.invoices.invoice.detail');

    // The parent is part of the release identity: the same entry with another parent is another release.
    const [line] = catalogReleaseLines([group]);
    const reparented: CatalogSnapshotEntry = {
      ...group,
      parentKey: CapabilityKeySchema.make('billing.invoices.invoice.list'),
    };
    expect(catalogReleaseLines([reparented])).not.toEqual([line]);

    // A snapshot whose field group names a parent the release does not contain is refused: a broken
    // catalog must never reach a decision (the caller answers 503, never a denial, on such a defect).
    const entries = [reparented];
    const digest = catalogReleaseDigest(entries);
    const snapshot = Schema.decodeResult(
      CatalogSnapshotSchema,
      ACCESS_MODEL_PARSE_OPTIONS,
    )({
      digest,
      entries,
      id: catalogReleaseId(digest),
      publishedAt,
    });
    expect(Result.isFailure(snapshot)).toBe(true);
  }),
);

it.effect('carries an ephemeral proof so a consumer never re-derives a policy input (O22, O87)', () =>
  Effect.sync(() => {
    const commit = 'billing.invoices.invoice.commit';
    const proofDeclaration: AccessDeclarationInput = {
      ...voidDeclaration(commit),
      ephemeral: true,
      modes: ['run'],
      risk: 'sensitive',
    };
    const withProof = publishedEntryOf(proofDeclaration);
    const [entry] = withProof.entries;
    expect(entry?.ephemeral).toBe(true);
    expect(entry?.modes).toEqual(['run']);
    // The proof is part of the release identity, so a capability that becomes ephemeral is a new release.
    const { ephemeral: _ephemeral, ...withoutProofDeclaration } = proofDeclaration;
    const withoutProof = publishedEntryOf(withoutProofDeclaration);
    expect(catalogReleaseLines(withProof.entries)).not.toEqual(catalogReleaseLines(withoutProof.entries));

    // So is the explicit-grant-only mark, which a release without it never states.
    const explicit = publishedEntryOf({
      ...proofDeclaration,
      explicitGrantOnly: true,
      risk: 'critical',
      selectors: ['all'],
    });
    expect(explicit.entries[0]?.explicitGrantOnly).toBe(true);
    expect(catalogReleaseLines(explicit.entries).join(',')).toContain('explicitGrantOnly=true');
    expect(catalogReleaseLines(withProof.entries).join(',')).not.toContain('explicitGrantOnly');

    // Negative control: only an Action may be ephemeral, and an ephemeral proof is run-only (O22).
    expect(
      Result.isFailure(
        projectPublishedCatalog([
          {
            declaration: { ...readDeclaration('billing.invoices.invoice.list'), ephemeral: true },
            moduleId: 'billing.invoices',
            published: true,
          },
        ]),
      ),
    ).toBe(true);
    expect(
      Result.isFailure(
        projectPublishedCatalog([
          {
            declaration: { ...voidDeclaration('billing.invoices.invoice.void'), ephemeral: true },
            moduleId: 'billing.invoices',
            published: true,
          },
        ]),
      ),
    ).toBe(true);
  }),
);

/*
 * T1-2: which paths a field group governs is part of what a release says. A path added to, removed
 * from or moved between groups under the same key, class and modes changes who sees the field, so it
 * must change the digest and show up as a declaration change, never as a silent same-key release.
 */
const detailWithGroups = (groups: readonly AccessFieldGroupInput[]): AccessCatalogDescriptor => ({
  accessDeclaration: readDeclaration('billing.invoices.invoice.detail'),
  accessFieldGroups: groups,
  entrypoint: readEntrypoint('billing.invoices', 'billing.invoices.invoice.detail'),
});
const groupWith = (key: string, fields: readonly string[]): AccessFieldGroupInput => ({
  ...marginsGroup(key),
  fields,
});
const releaseOfDetail = (groups: readonly AccessFieldGroupInput[]) =>
  Result.getOrThrow(
    releaseOf({
      installedModuleKeys: ['billing.invoices'],
      modules: [moduleOf('billing.invoices', [detailWithGroups(groups)])],
    }),
  );
const MARGINS = 'billing.invoices.invoice.detail.margins';
const COSTS = 'billing.invoices.invoice.detail.costs';

it.effect('carries the governed paths of a field group in the release entry', () =>
  Effect.sync(() => {
    const release = releaseOfDetail([groupWith(MARGINS, ['margins.net', 'margins.gross'])]);
    expect(release.entries.find(({ key }) => key === MARGINS)?.fields).toEqual(['margins.net', 'margins.gross']);
    // Only a field group governs paths; the read it rides carries none.
    expect(release.entries.find(({ key }) => key === 'billing.invoices.invoice.detail')?.fields).toBeUndefined();
  }),
);

it.effect('changes the release digest when a path is added to, removed from or moved between groups', () =>
  Effect.sync(() => {
    const before = releaseOfDetail([groupWith(MARGINS, ['margins.gross']), groupWith(COSTS, ['costs.unit'])]);
    const added = releaseOfDetail([
      groupWith(MARGINS, ['margins.gross', 'margins.net']),
      groupWith(COSTS, ['costs.unit']),
    ]);
    const removed = releaseOfDetail([groupWith(MARGINS, ['margins.gross']), groupWith(COSTS, ['costs.other'])]);
    const moved = releaseOfDetail([
      groupWith(MARGINS, ['margins.gross', 'costs.unit']),
      groupWith(COSTS, ['costs.other']),
    ]);
    const digests = [before, added, removed, moved].map(({ digest }) => digest);
    expect(new Set(digests).size).toBe(4);
    // The order a module lists its paths in is not content.
    const reordered = releaseOfDetail([
      groupWith(MARGINS, ['margins.net', 'margins.gross']),
      groupWith(COSTS, ['costs.unit']),
    ]);
    expect(reordered.digest).toBe(
      releaseOfDetail([groupWith(MARGINS, ['margins.gross', 'margins.net']), groupWith(COSTS, ['costs.unit'])]).digest,
    );
  }),
);

it('requires a field group entry to name its fields and refuses them on any other entry', () => {
  const group = {
    fieldClass: 'margins',
    key: MARGINS,
    kind: 'field_read',
    modes: ['run'],
    moduleKey: 'billing.invoices',
    parentKey: 'billing.invoices.invoice.detail',
    placement: { group: 'invoices', level: 'extended' },
    risk: 'sensitive',
    selectors: [],
  };
  const decode = Schema.decodeUnknownResult(CatalogSnapshotEntrySchema, ACCESS_MODEL_PARSE_OPTIONS);
  expect(Result.isFailure(decode(group))).toBe(true);
  expect(Result.isSuccess(decode({ ...group, fields: ['margins.gross'] }))).toBe(true);
  expect(Result.isFailure(decode({ ...group, fields: [] }))).toBe(true);
  const { parentKey: _parentKey, ...withoutParent } = group;
  const read = { ...withoutParent, key: 'billing.invoices.invoice.detail', kind: 'read' };
  expect(Result.isSuccess(decode(read))).toBe(true);
  expect(Result.isFailure(decode({ ...read, fields: ['margins.gross'] }))).toBe(true);
});

/* Page admission is structural (O88), yet a release has to show when it changes (#2251). */
const adminPageModule = (overrides: Partial<AccessDeclarationInput>) =>
  moduleOf('shell-super-app', [
    declarationOf(
      defineTenantModuleEntrypoint({
        access: 'read',
        authorization: { kind: 'protected' },
        entrypointKey: 'shell-super-app.page.access-agents',
        moduleKey: 'shell-super-app',
        role: 'page',
      }),
      {
        key: 'shell-super-app.access-admin.agents',
        kind: 'admin',
        modes: ['run'],
        placement: { group: 'access', level: 'manage' },
        risk: 'sensitive',
        selectors: [],
        ...overrides,
      },
    ),
  ]);
const adminPageRelease = (overrides: Partial<AccessDeclarationInput>) =>
  Result.getOrThrow(releaseOf({ installedModuleKeys: [], modules: [adminPageModule(overrides)] }));

it.effect('changes the release identity when only the admission of an administration page changes', () =>
  Effect.sync(() => {
    const admitted = adminPageRelease({ admitsAdminSurface: true });
    const withdrawn = adminPageRelease({});
    expect(withdrawn.digest).not.toBe(admitted.digest);
    expect(verifiedRelease(admitted)).toBe(true);
    expect(verifiedRelease(withdrawn)).toBe(true);
  }),
);

/** A module whose declarations come from a build that ran the staff Search alias rule over its manifest. */
const aliasChecked = (module: AccessCatalogModule): AccessCatalogModule => ({
  ...module,
  searchAliasesRecorded: true,
});

const aliasRecords = (modules: readonly AccessCatalogModule[]) =>
  Result.getOrThrow(releaseOf({ installedModuleKeys: [], modules })).entries.map(({ key, searchAliasesRecorded }) => [
    key,
    searchAliasesRecorded,
  ]);

it.effect('records that a field read group names every Search alias only where the manifest rule ran', () =>
  Effect.sync(() => {
    const module = moduleOf('billing.invoices', [detailWithGroups([groupWith(MARGINS, ['margins.gross'])])]);
    expect(aliasRecords([aliasChecked(module)])).toEqual([
      ['billing.invoices.invoice.detail', undefined],
      [MARGINS, true],
    ]);
    // Declarations retained from a build without the rule attest nothing, whatever else is checked beside them.
    expect(aliasRecords([module, aliasChecked(partiesModule)]).filter(([, record]) => record !== undefined)).toEqual(
      [],
    );
  }),
);

it.effect('verifies a release stored before either fact was recorded, with its digest unchanged', () =>
  Effect.sync(() => {
    const current = Result.getOrThrow(
      releaseOf({
        installedModuleKeys: [],
        modules: [aliasChecked(invoicesModule), adminPageModule({ admitsAdminSurface: true })],
      }),
    );
    // The same declarations as the previous binary stored them.
    const entries = current.entries.map(
      ({ admitsAdminSurface: _admits, searchAliasesRecorded: _aliases, ...stored }) => stored,
    );
    const digest = catalogReleaseDigest(entries);
    const stored = { ...current, digest, entries, id: catalogReleaseId(digest) };
    // The exact text the previous encoding hashed: neither new segment is present.
    expect(catalogReleaseLines(entries).some((line) => line.includes('='))).toBe(false);
    expect(verifiedRelease(stored)).toBe(true);
    // Stripping a recorded fact from a new release, or adding one to an old release, breaks its identity.
    expect(verifiedRelease({ ...current, entries })).toBe(false);
    expect(verifiedRelease({ ...stored, entries: current.entries })).toBe(false);
  }),
);

it.effect('recognises a release published before fields only from the declarations that produced it', () =>
  Effect.gen(function* preFieldsDeclarations() {
    // Stored releases decode without the rule that a new field group names its paths.
    const release = yield* Schema.decodeUnknownEffect(
      StoredCatalogSnapshotSchema,
      ACCESS_MODEL_PARSE_OPTIONS,
    )({ ...PRE_FIELDS_RELEASE, publishedAt });
    const modules = yield* Schema.decodeUnknownEffect(AccessCatalogModulesSchema)(PRE_FIELDS_DECLARATIONS);
    const declared = Result.getOrThrow(buildAccessCatalogRelease({ modules, publishedAt })).entries;

    expect(verifiedRelease(release)).toBe(true);
    expect(publishedBeforeFields(release, declared)).toBe(true);
    // Other declarations of the same keys are not the build that published it.
    const reRisked = declared.map((entry) => ({ ...entry, risk: 'routine' as const }));
    expect(publishedBeforeFields(release, reRisked)).toBe(false);
    expect(publishedBeforeFields(release, declared.slice(1))).toBe(false);
    // A release that carries its paths takes none from anywhere else.
    expect(publishedBeforeFields({ ...release, entries: declared }, declared)).toBe(false);
  }),
);

it.effect('recognises a release the demo trunk published with retirements before fields', () =>
  Effect.gen(function* retiringPreFieldsDeclarations() {
    const release = yield* Schema.decodeUnknownEffect(
      StoredCatalogSnapshotSchema,
      ACCESS_MODEL_PARSE_OPTIONS,
    )({ ...PRE_FIELDS_RETIRING_RELEASE, publishedAt });
    const modules = yield* Schema.decodeUnknownEffect(AccessCatalogModulesSchema)(PRE_FIELDS_DECLARATIONS);
    const declared = Result.getOrThrow(buildAccessCatalogRelease({ modules, publishedAt })).entries;

    expect(verifiedRelease(release)).toBe(true);
    // Its retirements are part of its identity: the same declarations reproduce it, so its paths can be recorded.
    expect(publishedBeforeFields(release, declared)).toBe(true);
    // A retirement it did not publish, or none, is another release.
    const otherReason = (release.retired ?? []).map((retirement) => ({ ...retirement, reason: 'Another reason.' }));
    expect(otherReason).toHaveLength(1);
    expect(publishedBeforeFields({ ...release, retired: otherReason }, declared)).toBe(false);
    expect(publishedBeforeFields({ ...release, retired: [] }, declared)).toBe(false);
  }),
);
