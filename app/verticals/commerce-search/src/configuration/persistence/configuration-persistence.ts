import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { LexiconRuleIdSchema } from '../../../shared/configuration/lexicon.ts';
import type { ConfigurationTarget } from '../../../shared/configuration/policy.ts';
import {
  BusinessDefaultsSchema,
  ConfigurationTargetSchema,
  OptionsSectionSchema,
  optionsLayerKey,
} from '../../../shared/configuration/policy.ts';
import {
  configurationActivations,
  configurationHeads,
  configurationRevisions,
  configurationSections,
  configurationValidations,
  lexiconRuleRetirements,
} from '../../database/schema.ts';
import {
  ConfigurationNotFound,
  ConfigurationPersistenceUnavailable,
  InvalidConfigurationWrite,
  InvocationConflict,
  StaleDraft,
  StaleGeneration,
  StaleValidation,
} from '../lifecycle/errors.ts';
import { ConfigurationJsonSchema, fingerprintConfigurationSection } from '../lifecycle/fingerprint.ts';
import { BusinessDefaultsCatalog } from '../policy/defaults.ts';

export type { ConfigurationTarget } from '../../../shared/configuration/policy.ts';

const ADOPT_DEFAULTS = 'ADOPT_DEFAULTS';
const OPTIONS = 'OPTIONS';
const LEXICON = 'LEXICON';
const MERCHANDISING = 'MERCHANDISING';
const DEFAULTS_ADOPTION = 'DEFAULTS_ADOPTION';
const READY = 'READY';
const TENANT = 'TENANT';
const STOREFRONT = 'STOREFRONT';
const ROLLBACK = 'ROLLBACK';
const MAX_CONFIGURATION_COUNTER = 2_147_483_647;
const parseOptions = { onExcessProperty: 'error' } as const;

type LayerAddress = Parameters<typeof optionsLayerKey>[0];
interface LexiconStorage {
  readonly layers: readonly LayerAddress[];
  readonly schemaVersion: 1;
}
type RuleList = readonly Schema.Json[];

export const ConfigurationSectionsSchema = <L extends LexiconStorage, M extends RuleList>(
  lexicon: Schema.Codec<L, unknown>,
  rules: Schema.Codec<M, unknown>,
) =>
  Schema.Struct({
    lexicon: Schema.toType(lexicon),
    merchandising: Schema.Struct({
      layers: Schema.Array(
        Schema.Union([
          ConfigurationTargetSchema.members[0].mapFields((fields) => ({ ...fields, rules: Schema.toType(rules) })),
          ConfigurationTargetSchema.members[1].mapFields((fields) => ({ ...fields, rules: Schema.toType(rules) })),
        ]),
      ).check(Schema.makeFilter((layers) => new Set(layers.map(optionsLayerKey)).size === layers.length)),
      schemaVersion: Schema.Literal(1),
    }),
    options: Schema.toType(OptionsSectionSchema),
  });

export type ConfigurationSections<L extends LexiconStorage, M extends RuleList> = ReturnType<
  typeof ConfigurationSectionsSchema<L, M>
>['Type'];
export type ConfigurationRevision = typeof configurationRevisions.$inferSelect;
export type ConfigurationValidation = typeof configurationValidations.$inferSelect;
export type ConfigurationActivation = typeof configurationActivations.$inferSelect;
type SectionKind = typeof configurationSections.$inferSelect.kind;
type Basis = Readonly<Record<string, Schema.Json>>;
export interface ConfigurationStorageCodecs<
  L extends LexiconStorage,
  M extends RuleList,
  B extends Basis,
  P extends string,
  W extends string,
> {
  readonly basis: Schema.Codec<B, unknown>;
  readonly lexicon: Schema.Codec<L, unknown>;
  readonly merchandisingRules: Schema.Codec<M, unknown>;
  readonly problem: Schema.Codec<P, unknown>;
  readonly warning: Schema.Codec<W, unknown>;
}

export interface SaveDraftInput<L extends LexiconStorage, M extends RuleList> {
  readonly actionInvocationId: string;
  readonly businessDefaultsVersion: string;
  readonly editedSection: ConfigurationRevision['editedSection'];
  readonly editedTarget: ConfigurationTarget;
  readonly expectedDraftVersion: number;
  readonly sections: ConfigurationSections<L, M>;
}

export interface RecordValidationInput {
  readonly actionInvocationId: string;
  readonly expectedGeneration: number;
  readonly revisionId: string;
  readonly target: ConfigurationTarget;
}

interface ValidationAssessment<B extends Basis, P extends string, W extends string> {
  readonly basis: B;
  readonly outcome: ConfigurationValidation['outcome'];
  readonly problems: readonly P[];
  readonly warnings: readonly W[];
}

interface ActivationInput {
  readonly actionInvocationId: string;
  readonly expectedGeneration: number;
  readonly operation: ConfigurationActivation['operation'];
  readonly revisionId: string;
  readonly sourceActivationId?: string;
  readonly target: ConfigurationTarget;
  readonly validationId: string;
}

type ActivationCandidate = Pick<ActivationInput, 'revisionId' | 'sourceActivationId' | 'validationId'>;
export type LoadLockedDraft = Effect.Effect<ConfigurationRevision | undefined, ConfigurationPersistenceUnavailable>;
type ResolveActivation = (
  loadDraft: LoadLockedDraft,
  replay: ConfigurationActivation | undefined,
) => Effect.Effect<
  ActivationCandidate,
  | ConfigurationNotFound
  | ConfigurationPersistenceUnavailable
  | InvalidConfigurationWrite
  | InvocationConflict
  | StaleValidation
>;
interface ActivationRequest extends Omit<ActivationInput, keyof ActivationCandidate> {
  readonly resolve: ResolveActivation;
}

const requiresDraftHead = (
  operation: ActivationInput['operation'],
  revisionId: string,
  source: ConfigurationActivation | undefined,
) =>
  operation === 'RESET' ||
  operation === ADOPT_DEFAULTS ||
  (operation === ROLLBACK && source?.revisionId !== revisionId);

interface CurrentAssessment<B extends Basis, P extends string, W extends string> extends ValidationAssessment<B, P, W> {
  /** Newly validated retirements defined in the target's layers, not inherited IDs. */
  readonly targetRetirementIds: readonly string[];
}

interface ActivationTransition<L extends LexiconStorage, M extends RuleList> {
  readonly operation: ConfigurationActivation['operation'];
  readonly previous: ConfigurationSections<L, M> | undefined;
}

/** Resolve target-owned retirements for this transition and keep the evidence fence held for use. */
export type WithCurrentAssessment<
  L extends LexiconStorage,
  M extends RuleList,
  B extends Basis,
  P extends string,
  W extends string,
  E,
  R,
> = <A, Failure, Requirements>(
  revision: ConfigurationRevision,
  sections: ConfigurationSections<L, M>,
  target: ConfigurationTarget,
  transition: ActivationTransition<L, M>,
  use: (assessment: CurrentAssessment<B, P, W>) => Effect.Effect<A, Failure, Requirements>,
) => Effect.Effect<A, E | Failure, R | Requirements>;

const unavailable = (cause: unknown) => new ConfigurationPersistenceUnavailable({ cause });
const invalid = (reason: string) => new InvalidConfigurationWrite({ reason });
const stale = (reason: string) => new StaleValidation({ reason });
const clock = sql`clock_timestamp()`;
const fingerprint = (body: Schema.Json) => fingerprintConfigurationSection(body).pipe(Effect.mapError(unavailable));
const storageJson = Schema.decodeUnknownEffect(ConfigurationJsonSchema);
type StorageCandidate = typeof Schema.Unknown.Type;
const decodeStorage = <T>(schema: Schema.Decoder<T>, input: StorageCandidate) =>
  storageJson(input).pipe(Effect.flatMap((json) => Schema.decodeUnknownEffect(schema)(json, parseOptions)));
const storageInput = <T>(schema: Schema.Decoder<T>, input: StorageCandidate, reason: string) =>
  decodeStorage(schema, input).pipe(Effect.catchTag('SchemaError', () => Effect.fail(invalid(reason))));
const storedFingerprint = <T>(value: T) =>
  storageJson(value).pipe(Effect.mapError(unavailable), Effect.flatMap(fingerprint));
const targetInput = (input: ConfigurationTarget) =>
  storageInput(ConfigurationTargetSchema, input, 'Invalid configuration target');
const storedTarget = (value: ConfigurationRevision['editedTarget']) =>
  decodeStorage(ConfigurationTargetSchema, value).pipe(Effect.mapError(unavailable));
const targetsEqual = Schema.toEquivalence(ConfigurationTargetSchema);
const address = (kind: SectionKind, hash: string) =>
  and(eq(configurationSections.kind, kind), eq(configurationSections.fingerprint, hash));
const emptySection = { layers: [], schemaVersion: 1 } as const;
const isTargetLayer = (layer: LayerAddress, target: ConfigurationTarget) =>
  'storefrontAppId' in layer
    ? target.kind === STOREFRONT && layer.storefrontAppId === target.storefrontAppId
    : target.kind === TENANT;
const scopedLayers = (
  section: { readonly layers: readonly LayerAddress[] },
  target: ConfigurationTarget,
  match: boolean,
) =>
  Object.fromEntries(
    section.layers.flatMap((layer) =>
      isTargetLayer(layer, target) === match ? [[optionsLayerKey(layer), layer]] : [],
    ),
  );

/** All writes run in the caller's owner-scoped transaction; failures must roll it back. */
export const makeConfigurationRepository = <
  L extends LexiconStorage,
  M extends RuleList,
  B extends Basis,
  P extends string,
  W extends string,
>(
  transaction: ScopedTransactionExecutor,
  {
    codecs,
    principalId,
  }: Pick<OperationalScope, 'principalId'> & { readonly codecs: ConfigurationStorageCodecs<L, M, B, P, W> },
) => {
  const sectionsSchema = ConfigurationSectionsSchema(codecs.lexicon, codecs.merchandisingRules);
  const basisSchema = Schema.toType(codecs.basis);
  const envelopeSchema = Schema.Struct({ basis: basisSchema, target: ConfigurationTargetSchema });
  const diagnosticFields = {
    outcome: Schema.Literals([READY, 'BLOCKED']),
    problems: codecs.problem.pipe(Schema.toType, Schema.Array),
    warnings: codecs.warning.pipe(Schema.toType, Schema.Array),
  };
  const uncheckedDiagnostics = Schema.Struct(diagnosticFields);
  const matchesOutcome = Schema.makeFilter(
    ({ outcome, problems }: typeof uncheckedDiagnostics.Type) => (outcome === READY) === (problems.length === 0),
  );
  const diagnosticsSchema = uncheckedDiagnostics.check(matchesOutcome);
  const assessmentSchema = Schema.Struct({ basis: basisSchema, ...diagnosticFields }).check(matchesOutcome);
  const currentAssessmentSchema = Schema.Struct({
    ...assessmentSchema.fields,
    targetRetirementIds: LexiconRuleIdSchema.pipe(Schema.toType, Schema.Array),
  }).check(matchesOutcome);
  const decodeValidation = Effect.fnUntraced(function* decodeValidation(row: ConfigurationValidation) {
    const [envelope, diagnostics] = yield* Effect.all(
      [
        decodeStorage(envelopeSchema, row.basis),
        decodeStorage(diagnosticsSchema, {
          outcome: row.outcome,
          problems: row.problems,
          warnings: row.warnings,
        }),
      ],
      { concurrency: 1 },
    ).pipe(Effect.mapError(unavailable));
    if ((yield* fingerprint(envelope)) !== row.basisFingerprint) {
      return yield* unavailable('Validation basis fingerprint mismatch');
    }
    return { ...row, ...diagnostics, ...envelope };
  });
  const { tenantId } = transaction.scope;
  const headScope = eq(configurationHeads.tenantId, tenantId);
  const revisionScope = eq(configurationRevisions.tenantId, tenantId);
  const validationScope = eq(configurationValidations.tenantId, tenantId);
  const activationScope = eq(configurationActivations.tenantId, tenantId);
  const retirementScope = eq(lexiconRuleRetirements.tenantId, tenantId);

  const headQuery = () => transaction.select().from(configurationHeads).where(headScope);
  const loadHead = Effect.fn('CommerceSearch.loadConfigurationHead')(function* loadHead() {
    const [head] = yield* headQuery().pipe(Effect.mapError(unavailable));
    return {
      activeGeneration: head?.activeGeneration ?? 0,
      draftVersion: head?.draftVersion ?? 0,
      initialDefaultsVersion: head?.initialDefaultsVersion ?? BusinessDefaultsCatalog.currentVersion,
    };
  });
  const lockHead = Effect.fn('CommerceSearch.lockConfigurationHead')(function* lockHead() {
    yield* transaction
      .insert(configurationHeads)
      .values({ initialDefaultsVersion: BusinessDefaultsCatalog.currentVersion, tenantId })
      .onConflictDoNothing()
      .pipe(Effect.mapError(unavailable));
    const [head] = yield* headQuery().for('update').pipe(Effect.mapError(unavailable));
    if (head === undefined) {
      return yield* unavailable('Missing locked configuration head');
    }
    return head;
  });
  const loadRevision = Effect.fn('CommerceSearch.loadConfigurationRevision')(function* loadRevision(
    revisionId: string,
  ) {
    const [row] = yield* transaction
      .select()
      .from(configurationRevisions)
      .where(and(revisionScope, eq(configurationRevisions.revisionId, revisionId)))
      .pipe(Effect.mapError(unavailable));
    if (row === undefined) {
      return yield* new ConfigurationNotFound({ id: revisionId });
    }
    return row;
  });
  const loadActivation = Effect.fn('CommerceSearch.loadConfigurationActivation')(function* loadActivation(
    activationId: string,
  ) {
    const [row] = yield* transaction
      .select()
      .from(configurationActivations)
      .where(and(activationScope, eq(configurationActivations.activationId, activationId)))
      .pipe(Effect.mapError(unavailable));
    if (row === undefined) {
      return yield* new ConfigurationNotFound({ id: activationId });
    }
    return row;
  });
  const loadActive = Effect.fn('CommerceSearch.loadActiveConfiguration')(function* loadActive() {
    const [row] = yield* transaction
      .select({ activation: configurationActivations })
      .from(configurationHeads)
      .innerJoin(
        configurationActivations,
        and(activationScope, eq(configurationActivations.generation, configurationHeads.activeGeneration)),
      )
      .where(headScope)
      .pipe(Effect.mapError(unavailable));
    return row?.activation;
  });
  const loadActivationByInvocation = Effect.fn('CommerceSearch.loadActivationByInvocation')(
    function* loadActivationByInvocation(actionInvocationId: string) {
      const [row] = yield* transaction
        .select()
        .from(configurationActivations)
        .where(and(activationScope, eq(configurationActivations.actionInvocationId, actionInvocationId)))
        .pipe(Effect.mapError(unavailable));
      return row;
    },
  );
  const loadLatestValidation = Effect.fn('CommerceSearch.loadLatestValidation')(function* loadLatestValidation(
    revisionId: string,
  ) {
    const [row] = yield* transaction
      .select()
      .from(configurationValidations)
      .where(and(validationScope, eq(configurationValidations.revisionId, revisionId)))
      .orderBy(desc(configurationValidations.recordedAt), desc(configurationValidations.validationId))
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    return row === undefined ? undefined : yield* decodeValidation(row);
  });
  const loadSections = Effect.fn('CommerceSearch.loadConfigurationSections')(function* loadSections(
    revisionId: string,
  ) {
    const revision = yield* loadRevision(revisionId);
    const rows = yield* transaction
      .select({ body: configurationSections.body, kind: configurationSections.kind })
      .from(configurationSections)
      .where(
        and(
          eq(configurationSections.tenantId, tenantId),
          or(
            address(LEXICON, revision.lexiconFingerprint),
            address(MERCHANDISING, revision.merchandisingFingerprint),
            address(OPTIONS, revision.optionsFingerprint),
          ),
        ),
      )
      .pipe(Effect.mapError(unavailable));
    const sections = yield* decodeStorage(sectionsSchema, {
      lexicon: rows.find(({ kind }) => kind === LEXICON)?.body,
      merchandising: rows.find(({ kind }) => kind === MERCHANDISING)?.body,
      options: rows.find(({ kind }) => kind === OPTIONS)?.body,
    }).pipe(Effect.mapError(unavailable));
    if (
      (yield* storedFingerprint(sections.lexicon)) !== revision.lexiconFingerprint ||
      (yield* storedFingerprint(sections.merchandising)) !== revision.merchandisingFingerprint ||
      (yield* storedFingerprint(sections.options)) !== revision.optionsFingerprint
    ) {
      return yield* unavailable('Configuration section fingerprint mismatch');
    }
    return sections;
  });
  const loadBaseRevision = Effect.fn('CommerceSearch.loadBaseRevision')(function* loadBaseRevision(
    draftVersion: number,
  ) {
    const [base] =
      draftVersion === 0
        ? []
        : yield* transaction
            .select()
            .from(configurationRevisions)
            .where(and(revisionScope, eq(configurationRevisions.revisionNumber, draftVersion)))
            .pipe(Effect.mapError(unavailable));
    if (base === undefined && draftVersion !== 0) {
      return yield* unavailable('Missing head draft revision');
    }
    return base;
  });
  const sectionNames = { [LEXICON]: 'lexicon', [MERCHANDISING]: 'merchandising', [OPTIONS]: 'options' } as const;
  const verifyDraftChanges = Effect.fnUntraced(function* verifyDraftChanges(
    base: ConfigurationRevision | undefined,
    candidates: readonly {
      readonly body: { readonly layers: readonly LayerAddress[] };
      readonly fingerprint: string;
      readonly kind: SectionKind;
      readonly prior: string | undefined;
    }[],
    initialDefaultsVersion: string,
    defaultsVersion: string,
    editedSection: SaveDraftInput<L, M>['editedSection'],
    editedTarget: ConfigurationTarget,
  ) {
    const emptyFingerprint = base === undefined ? yield* fingerprint(emptySection) : undefined;
    if (
      candidates.some(
        ({ fingerprint: digest, kind, prior }) => digest !== (prior ?? emptyFingerprint) && kind !== editedSection,
      ) ||
      (editedSection === DEFAULTS_ADOPTION
        ? editedTarget.kind !== TENANT
        : defaultsVersion !== (base?.businessDefaultsVersion ?? initialDefaultsVersion))
    ) {
      return yield* invalid('Save changes content outside the edited section');
    }
    const edited = candidates.find(({ kind }) => kind === editedSection);
    if (edited !== undefined && edited.fingerprint !== (edited.prior ?? emptyFingerprint)) {
      const previous = base === undefined ? undefined : yield* loadSections(base.revisionId);
      const previousSection = previous === undefined ? emptySection : previous[sectionNames[edited.kind]];
      if (
        (yield* storedFingerprint(scopedLayers(edited.body, editedTarget, false))) !==
        (yield* storedFingerprint(scopedLayers(previousSection, editedTarget, false)))
      ) {
        return yield* invalid('Save changes non-target configuration layers');
      }
    }
    return true;
  });

  const saveDraft = Effect.fn('CommerceSearch.saveConfigurationDraft')(function* saveDraft(
    input: SaveDraftInput<L, M>,
  ) {
    const { actionInvocationId, businessDefaultsVersion, editedSection, expectedDraftVersion } = input;
    const [editedTarget, sections, defaultsVersion] = yield* Effect.all(
      [
        targetInput(input.editedTarget),
        storageInput(sectionsSchema, input.sections, 'Invalid configuration sections'),
        storageInput(
          BusinessDefaultsSchema.fields.version,
          businessDefaultsVersion,
          'Invalid business defaults version',
        ),
      ],
      { concurrency: 1 },
    );
    const addresses = {
      businessDefaultsVersion: defaultsVersion,
      lexiconFingerprint: yield* storedFingerprint(sections.lexicon),
      merchandisingFingerprint: yield* storedFingerprint(sections.merchandising),
      optionsFingerprint: yield* storedFingerprint(sections.options),
    };
    const hash = yield* fingerprint(addresses);
    const head = yield* lockHead();
    const [replay] = yield* transaction
      .select()
      .from(configurationRevisions)
      .where(and(revisionScope, eq(configurationRevisions.actionInvocationId, actionInvocationId)))
      .pipe(Effect.mapError(unavailable));
    if (replay !== undefined) {
      if (
        replay.fingerprint !== hash ||
        replay.principalId !== principalId ||
        replay.editedSection !== editedSection ||
        replay.revisionNumber !== expectedDraftVersion + 1 ||
        !targetsEqual(yield* storedTarget(replay.editedTarget), editedTarget)
      ) {
        return yield* new InvocationConflict({ invocation: actionInvocationId });
      }
      return replay;
    }
    if (head.draftVersion !== expectedDraftVersion) {
      return yield* new StaleDraft({ current: head.draftVersion, expected: expectedDraftVersion });
    }
    if (head.draftVersion === MAX_CONFIGURATION_COUNTER) {
      return yield* invalid('Draft version cannot advance past the SQL integer maximum');
    }
    const base = yield* loadBaseRevision(head.draftVersion);
    const candidates = [
      {
        body: sections.lexicon,
        fingerprint: addresses.lexiconFingerprint,
        kind: LEXICON,
        prior: base?.lexiconFingerprint,
      },
      {
        body: sections.merchandising,
        fingerprint: addresses.merchandisingFingerprint,
        kind: MERCHANDISING,
        prior: base?.merchandisingFingerprint,
      },
      {
        body: sections.options,
        fingerprint: addresses.optionsFingerprint,
        kind: OPTIONS,
        prior: base?.optionsFingerprint,
      },
    ] as const;
    yield* verifyDraftChanges(
      base,
      candidates,
      head.initialDefaultsVersion,
      defaultsVersion,
      editedSection,
      editedTarget,
    );
    const writes = candidates.filter(({ fingerprint: digest, prior }) => digest !== prior);
    if (writes.length > 0) {
      yield* transaction
        .insert(configurationSections)
        .values(writes.map(({ body, fingerprint: digest, kind }) => ({ body, fingerprint: digest, kind, tenantId })))
        .onConflictDoNothing({
          target: [configurationSections.tenantId, configurationSections.kind, configurationSections.fingerprint],
        })
        .pipe(Effect.mapError(unavailable));
    }
    const [row] = yield* transaction
      .insert(configurationRevisions)
      .values({
        ...addresses,
        actionInvocationId,
        basedOnRevisionId: base?.revisionId,
        editedSection,
        editedTarget,
        fingerprint: hash,
        principalId,
        revisionNumber: head.draftVersion + 1,
        tenantId,
      })
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (row === undefined) {
      return yield* unavailable('Missing inserted configuration revision');
    }
    yield* transaction
      .update(configurationHeads)
      .set({ draftVersion: row.revisionNumber, updatedAt: clock })
      .where(headScope)
      .pipe(Effect.mapError(unavailable));
    return row;
  });

  const recordValidation = Effect.fn('CommerceSearch.recordConfigurationValidation')(function* recordValidation<E, R>(
    input: RecordValidationInput,
    assess: (
      revision: ConfigurationRevision,
      target: ConfigurationTarget,
    ) => Effect.Effect<ValidationAssessment<B, P, W>, E, R>,
  ) {
    const { actionInvocationId, expectedGeneration, revisionId } = input;
    const target = yield* targetInput(input.target);
    const head = yield* lockHead();
    const [existing] = yield* transaction
      .select()
      .from(configurationValidations)
      .where(and(validationScope, eq(configurationValidations.actionInvocationId, actionInvocationId)))
      .pipe(Effect.mapError(unavailable));
    if (existing !== undefined) {
      const replay = yield* decodeValidation(existing);
      if (
        replay.principalId !== principalId ||
        replay.observedGeneration !== expectedGeneration ||
        replay.revisionId !== revisionId ||
        !targetsEqual(replay.target, target)
      ) {
        return yield* new InvocationConflict({ invocation: actionInvocationId });
      }
      return replay;
    }
    if (head.activeGeneration !== expectedGeneration) {
      return yield* new StaleGeneration({ current: head.activeGeneration, expected: expectedGeneration });
    }
    const revision = yield* loadRevision(revisionId);
    const assessed = yield* assess(revision, target);
    const { basis, outcome, problems, warnings } = yield* storageInput(
      assessmentSchema,
      assessed,
      'Invalid validation evidence',
    );
    const envelope = { basis, target };
    const basisFingerprint = yield* fingerprint(envelope);
    const { fingerprint: revisionFingerprint } = revision;
    const [row] = yield* transaction
      .insert(configurationValidations)
      .values({
        actionInvocationId,
        basis: envelope,
        basisFingerprint,
        observedGeneration: expectedGeneration,
        outcome,
        principalId,
        problems,
        revisionFingerprint,
        revisionId,
        tenantId,
        warnings,
      })
      .returning()
      .pipe(Effect.mapError(unavailable));
    if (row === undefined) {
      return yield* unavailable('Missing inserted configuration validation');
    }
    return yield* decodeValidation(row);
  });

  const resolveRollbackSource = Effect.fn('CommerceSearch.resolveRollbackSource')(function* resolveRollbackSource(
    input: ActivationInput,
    target: ConfigurationTarget,
  ) {
    const { expectedGeneration, operation, sourceActivationId } = input;
    if ((operation === ROLLBACK) !== (sourceActivationId !== undefined)) {
      return yield* invalid('Only rollback names a source activation, and its source is required');
    }
    const source = sourceActivationId === undefined ? undefined : yield* loadActivation(sourceActivationId);
    if (
      source !== undefined &&
      (source.generation >= expectedGeneration || !targetsEqual(yield* storedTarget(source.target), target))
    ) {
      return yield* invalid('Rollback must name a historical activation of this target');
    }
    return source;
  });

  const verifyTransition = Effect.fnUntraced(function* verifyTransition({
    operation,
    previous,
    previousSections,
    revision,
    sections,
    source,
    target,
  }: {
    readonly operation: ConfigurationActivation['operation'];
    readonly previous: ConfigurationActivation | undefined;
    readonly previousSections: ConfigurationSections<L, M> | undefined;
    readonly revision: ConfigurationRevision;
    readonly sections: ConfigurationSections<L, M>;
    readonly source: ConfigurationActivation | undefined;
    readonly target: ConfigurationTarget;
  }) {
    const partition = (content: ConfigurationSections<L, M> | undefined, match: boolean) => ({
      lexicon: scopedLayers(content?.lexicon ?? emptySection, target, match),
      merchandising: scopedLayers(content?.merchandising ?? emptySection, target, match),
      options: scopedLayers(content?.options ?? emptySection, target, match),
    });
    if (
      (yield* storedFingerprint(partition(sections, false))) !==
      (yield* storedFingerprint(partition(previousSections, false)))
    ) {
      return yield* invalid('Activation changes non-target configuration layers');
    }
    if (
      operation === ADOPT_DEFAULTS &&
      (target.kind !== TENANT ||
        (yield* storedFingerprint(partition(sections, true))) !==
          (yield* storedFingerprint(partition(previousSections, true))))
    ) {
      return yield* invalid('Defaults adoption must preserve all layers and target the Tenant');
    }
    if (
      operation === 'RESET' &&
      (yield* storedFingerprint(partition(sections, true))) !== (yield* storedFingerprint(partition(undefined, true)))
    ) {
      return yield* invalid('Reset must remove every target layer');
    }
    if (target.kind === STOREFRONT || (operation !== ADOPT_DEFAULTS && source === undefined)) {
      const activeVersion =
        previous === undefined
          ? (yield* loadHead()).initialDefaultsVersion
          : (yield* loadRevision(previous.revisionId)).businessDefaultsVersion;
      if (revision.businessDefaultsVersion !== activeVersion) {
        return yield* invalid('Activation changes business defaults outside Tenant adoption or rollback');
      }
    }
    if (source !== undefined) {
      const historicalSections = yield* loadSections(source.revisionId);
      if (
        (yield* storedFingerprint(partition(sections, true))) !==
        (yield* storedFingerprint(partition(historicalSections, true)))
      ) {
        return yield* invalid('Rollback candidate does not restore source target layers');
      }
      if (target.kind === TENANT) {
        const historicalRevision = yield* loadRevision(source.revisionId);
        if (revision.businessDefaultsVersion !== historicalRevision.businessDefaultsVersion) {
          return yield* invalid('Rollback candidate does not restore source business defaults');
        }
      }
    }
    return true;
  });

  const matchesActivationRequest = Effect.fnUntraced(function* matchesActivationRequest(
    replay: ConfigurationActivation,
    input: ActivationInput,
    target: ConfigurationTarget,
  ) {
    return (
      replay.principalId === principalId &&
      replay.operation === input.operation &&
      replay.revisionId === input.revisionId &&
      replay.validationId === input.validationId &&
      replay.generation === input.expectedGeneration + 1 &&
      replay.sourceActivationId === (input.sourceActivationId ?? null) &&
      targetsEqual(yield* storedTarget(replay.target), target)
    );
  });

  const commitActivation = Effect.fn('CommerceSearch.commitConfigurationActivation')(function* commitActivation<E, R>(
    request: ActivationInput | ActivationRequest,
    withCurrentAssessment: WithCurrentAssessment<L, M, B, P, W, E, R>,
  ) {
    const { actionInvocationId, expectedGeneration, operation } = request;
    const target = yield* targetInput(request.target);
    const head = yield* lockHead();
    const replay = yield* loadActivationByInvocation(actionInvocationId);
    const candidate =
      'resolve' in request ? yield* request.resolve(loadBaseRevision(head.draftVersion), replay) : request;
    const { revisionId, sourceActivationId, validationId } = candidate;
    const input = { ...candidate, actionInvocationId, expectedGeneration, operation, target };
    if (replay !== undefined) {
      if (!(yield* matchesActivationRequest(replay, input, target))) {
        return yield* new InvocationConflict({ invocation: actionInvocationId });
      }
      return replay;
    }
    if (head.activeGeneration !== expectedGeneration) {
      return yield* new StaleGeneration({ current: head.activeGeneration, expected: expectedGeneration });
    }
    if (head.activeGeneration === MAX_CONFIGURATION_COUNTER) {
      return yield* invalid('Active generation cannot advance past the SQL integer maximum');
    }
    const revision = yield* loadRevision(revisionId);
    const validation = yield* loadLatestValidation(revision.revisionId);
    if (
      validation === undefined ||
      validation.validationId !== validationId ||
      validation.outcome !== READY ||
      !targetsEqual(validation.target, target) ||
      validation.revisionFingerprint !== revision.fingerprint ||
      validation.observedGeneration !== expectedGeneration
    ) {
      return yield* stale('Activation requires the latest READY validation of this exact revision and generation');
    }
    const [source, previous] = yield* Effect.all([resolveRollbackSource(input, target), loadActive()], {
      concurrency: 1,
    });
    if (expectedGeneration !== 0 && previous?.generation !== expectedGeneration) {
      return yield* unavailable('Missing previous configuration activation');
    }
    const sections = yield* loadSections(revisionId);
    const previousSections = previous === undefined ? undefined : yield* loadSections(previous.revisionId);
    yield* verifyTransition({ operation, previous, previousSections, revision, sections, source, target });
    if (revision.revisionNumber !== head.draftVersion && requiresDraftHead(operation, revisionId, source)) {
      return yield* stale('Activation candidate is no longer the current draft or the historical rollback source');
    }
    return yield* withCurrentAssessment(
      revision,
      sections,
      target,
      { operation, previous: previousSections },
      Effect.fnUntraced(function* writeCurrentActivation(assessment) {
        const current = yield* storageInput(currentAssessmentSchema, assessment, 'Invalid current validation evidence');
        const retired = [...new Set(current.targetRetirementIds)];
        if (
          current.outcome !== READY ||
          (yield* fingerprint({ basis: current.basis, target })) !== validation.basisFingerprint
        ) {
          return yield* stale('Readiness changed since validation');
        }
        const [row] = yield* transaction
          .insert(configurationActivations)
          .values({
            actionInvocationId,
            basisFingerprint: validation.basisFingerprint,
            generation: expectedGeneration + 1,
            operation,
            previousActivationId: previous?.activationId,
            previousGeneration: previous?.generation,
            principalId,
            revisionId,
            sourceActivationId,
            sourceGeneration: source?.generation,
            target,
            tenantId,
            validationId,
          })
          .returning()
          .pipe(Effect.mapError(unavailable));
        if (row === undefined) {
          return yield* unavailable('Missing inserted configuration activation');
        }
        if (retired.length > 0) {
          yield* transaction
            .insert(lexiconRuleRetirements)
            .values(
              retired.map((ruleId) => ({
                actionInvocationId,
                principalId,
                retiredInActivationId: row.activationId,
                ruleId,
                tenantId,
              })),
            )
            .onConflictDoNothing({ target: [lexiconRuleRetirements.tenantId, lexiconRuleRetirements.ruleId] })
            .pipe(Effect.mapError(unavailable));
        }
        yield* transaction
          .update(configurationHeads)
          .set({ activeGeneration: row.generation, updatedAt: clock })
          .where(headScope)
          .pipe(Effect.mapError(unavailable));
        return row;
      }),
    );
  });

  return {
    commitActivation,
    listActivations: Effect.fn('CommerceSearch.listConfigurationActivations')(function* listActivations(
      limit: number,
      before?: number,
    ) {
      return yield* transaction
        .select()
        .from(configurationActivations)
        .where(and(activationScope, before === undefined ? undefined : lt(configurationActivations.generation, before)))
        .orderBy(desc(configurationActivations.generation))
        .limit(limit)
        .pipe(Effect.mapError(unavailable));
    }),
    listRevisions: Effect.fn('CommerceSearch.listConfigurationRevisions')(function* listRevisions(
      limit: number,
      before?: number,
    ) {
      return yield* transaction
        .select()
        .from(configurationRevisions)
        .where(and(revisionScope, before === undefined ? undefined : lt(configurationRevisions.revisionNumber, before)))
        .orderBy(desc(configurationRevisions.revisionNumber))
        .limit(limit)
        .pipe(Effect.mapError(unavailable));
    }),
    loadActivation,
    loadActivationByInvocation,
    loadActive,
    loadHead,
    loadLatestValidation,
    loadRetirements: Effect.fn('CommerceSearch.loadLexiconRetirements')(function* loadRetirements(
      ruleIds?: readonly string[],
    ) {
      if (ruleIds?.length === 0) {
        return [];
      }
      return yield* transaction
        .select()
        .from(lexiconRuleRetirements)
        .where(
          and(retirementScope, ruleIds === undefined ? undefined : inArray(lexiconRuleRetirements.ruleId, ruleIds)),
        )
        .orderBy(lexiconRuleRetirements.ruleId)
        .pipe(Effect.mapError(unavailable));
    }),
    loadRevision,
    loadSections,
    recordValidation,
    saveDraft,
  };
};
