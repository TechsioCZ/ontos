#!/usr/bin/env node
import { NodeServices } from '@effect/platform-node';
import { Config, Console, Effect, Exit, Layer, Option, Redacted, Schema } from 'effect';
import { Command, Flag } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { ActivateStorefrontSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/activate-storefront-search-configuration.ts';
import { SaveStorefrontSearchConfigurationDraftPayloadSchema } from '../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { ValidateStorefrontSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import type { ConfigurationView } from '../../verticals/commerce-search/shared/configuration-contracts.ts';
import {
  SearchOptionsPatchSchema,
  SearchOptionsSchema,
  facetSelectionKeyText,
  fieldKeyText,
  optionsLayerKey,
} from '../../verticals/commerce-search/shared/configuration/policy.ts';
import type { SearchOptionsPatch } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import { executeActivateStorefrontSearchConfigurationWithAuthorization } from '../../verticals/commerce-search/src/api/activate-storefront-search-configuration-action-client.ts';
import { executeSaveStorefrontSearchConfigurationDraftWithAuthorization } from '../../verticals/commerce-search/src/api/save-storefront-search-configuration-draft-action-client.ts';
import { executeSearchConfigurationCurrentWithAuthorization } from '../../verticals/commerce-search/src/api/search-configuration-current-client.ts';
import { executeSearchConfigurationRevisionsWithAuthorization } from '../../verticals/commerce-search/src/api/search-configuration-revisions-client.ts';
import { executeValidateStorefrontSearchConfigurationWithAuthorization } from '../../verticals/commerce-search/src/api/validate-storefront-search-configuration-action-client.ts';
import {
  ConfigurationJsonSchema,
  fingerprintConfigurationSection,
} from '../../verticals/commerce-search/src/configuration/lifecycle/fingerprint.ts';
import { governedAction } from '../search-local/owner-call.mts';
import { ownerCallContext, signIn } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import { loadConfig } from './config.mts';
import { ProofRecorderLive } from './report.mts';
import { DEFAULT_AUTOCOMPLETE } from './suggestion-groups.mts';

// D26 changes an existing Demo storefront, never its client, keys, workloads or projection enrollment.
const target = { kind: 'STOREFRONT', storefrontAppId: 'ontos-demo-search' } as const;
const languageTag = 'cs';
const audience = 'commerce-search';
const phase = 'storefront';
const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());
const sameOptions = Schema.toEquivalence(SearchOptionsSchema);

export class ConfigurationRefused extends Schema.TaggedError<ConfigurationRefused>()('ConfigurationRefused', {
  message: Schema.String,
}) {}
const refuse = (message: string) => new ConfigurationRefused({ message });

const current = (session: StaffSession) =>
  Effect.gen(function* readCurrent() {
    const owner = yield* ownerCallContext(session, phase, 'current search configuration', audience);
    const view = yield* executeSearchConfigurationCurrentWithAuthorization(
      { languageTag, target },
      Redacted.value(owner.credential),
      yield* newId,
      { baseUrl: owner.baseUrl, compositionRevision: owner.compositionRevision },
    );
    if (
      !('revisionId' in view) ||
      view.scope.tenantId !== session.tenantId ||
      view.scope.storefrontAppId !== target.storefrontAppId ||
      view.scope.languageTag !== languageTag
    ) {
      return yield* refuse('Expected an active configuration for this Demo tenant, storefront and language.');
    }
    return view;
  });

// Validations and activations share the history pages. The first page need not contain a revision.
const revisionAt = (session: StaffSession, version: number, headVersion = version) =>
  Effect.gen(function* readRevision() {
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const owner = yield* ownerCallContext(session, phase, 'search configuration history', audience);
      const page = yield* executeSearchConfigurationRevisionsWithAuthorization(
        cursor === undefined ? { limit: 100 } : { cursor, limit: 100 },
        Redacted.value(owner.credential),
        yield* newId,
        { baseUrl: owner.baseUrl, compositionRevision: owner.compositionRevision },
      );
      const revisions = page.items.flatMap((item) => (item.kind === 'REVISION' ? [item.revision] : []));
      if (revisions.some((revision) => revision.revisionNumber > headVersion)) {
        return yield* refuse('The draft advanced during the configuration check.');
      }
      const found = revisions.find((revision) => revision.revisionNumber === version);
      if (found !== undefined) {
        return found;
      }
      if (page.next === undefined || seen.has(page.next)) {
        return yield* refuse('The requested draft version could not be verified in Search history.');
      }
      seen.add(page.next);
      cursor = page.next;
    }
  });

/**
 * The current read returns effective values, not the sparse layers the save Action replaces. Keep only
 * storefront overrides. Never write this reconstruction unless the owner's complete revision digest
 * matches: even a locale absent from this view, or a keyed override we cannot reconstruct, stops the edit.
 */
const storefrontOverrides = ({ options, provenance, revisionId }: Effect.Success<ReturnType<typeof current>>) => {
  const activeId: string = revisionId;
  const layerKey = optionsLayerKey(target);
  const owned = (path: string) => {
    const origin = provenance[path];
    return origin?.kind === target.kind && origin.layerKey === layerKey && origin.revisionId === activeId;
  };
  const leaves = (path: string, value: Readonly<Record<string, boolean | number | string>>) =>
    Object.entries(value).filter(([key]) => owned(`${path}.${key}`));
  const nested = ['autocompleteLimits', 'fullSearch', 'classWeights', 'typoBudgets'] as const;
  const entries = Object.entries(options).filter(([key]) => owned(key));
  const groups = nested.flatMap((group) => {
    const overrides = leaves(group, options[group]);
    return overrides.length === 0 ? [] : [[group, Object.fromEntries(overrides)] as const];
  });
  const fields = options.fields.flatMap(({ key, ...values }) => {
    const overrides = leaves(`fields.${fieldKeyText(key)}`, values);
    return overrides.length === 0 ? [] : [{ key, ...Object.fromEntries(overrides) }];
  });
  const facetSelections = options.facetSelections.flatMap(({ key, ...values }) => {
    const overrides = leaves(`facetSelections.${facetSelectionKeyText(key)}`, values);
    return overrides.length === 0 ? [] : [{ key, ...Object.fromEntries(overrides) }];
  });
  const keyed = Object.entries({ facetSelections, fields }).filter(([, overrides]) => overrides.length > 0);
  return Schema.decodeUnknownEffect(SearchOptionsPatchSchema, { onExcessProperty: 'error' })(
    Object.fromEntries([...entries, ...groups, ...keyed]),
  );
};

// Demo was provisioned with one storefront layer and empty Lexicon and Merchandising sections.
const demoFingerprint = (businessDefaultsVersion: string, options: SearchOptionsPatch) =>
  Effect.gen(function* fingerprint() {
    const empty = yield* fingerprintConfigurationSection({ layers: [], schemaVersion: 1 });
    const section = yield* Schema.decodeUnknownEffect(ConfigurationJsonSchema)({
      layers: [{ ...target, options }],
      schemaVersion: 1,
    });
    return yield* fingerprintConfigurationSection({
      businessDefaultsVersion,
      lexiconFingerprint: empty,
      merchandisingFingerprint: empty,
      optionsFingerprint: yield* fingerprintConfigurationSection(section),
    });
  });

const enableGroups = <Options extends SearchOptionsPatch>(options: Options) => ({
  ...options,
  autocompleteLimits: {
    ...options.autocompleteLimits,
    categories: DEFAULT_AUTOCOMPLETE.limits.categories,
    content: DEFAULT_AUTOCOMPLETE.limits.content,
  },
  fullSearch: { ...options.fullSearch, categories: true, content: true },
});

interface ActivationOptions {
  readonly apply: boolean;
  readonly resumeRevision: Option.Option<string>;
}

const groupsEnabled = (options: ConfigurationView['options']) =>
  Effect.gen(function* checkGroups() {
    const { autocompleteEnabled, autocompleteLimits, fullSearch } = options;
    if (!autocompleteEnabled) {
      return yield* refuse('Autocomplete is disabled for this storefront. Refusing to change that setting.');
    }
    if (
      fullSearch.categories &&
      fullSearch.content &&
      autocompleteLimits.categories > 0 &&
      autocompleteLimits.content > 0
    ) {
      return true;
    }
    if (
      fullSearch.categories ||
      fullSearch.content ||
      autocompleteLimits.categories !== 0 ||
      autocompleteLimits.content !== 0
    ) {
      return yield* refuse('The group settings differ from the disabled Demo configuration.');
    }
    return false;
  });

const activate = (
  session: StaffSession,
  before: Effect.Success<ReturnType<typeof current>>,
  draft: Effect.Success<ReturnType<typeof revisionAt>>,
) =>
  Effect.gen(function* validateAndActivate() {
    const { generation } = before;
    const candidateId = draft.revisionId;
    const validated = yield* governedAction({
      audience,
      candidate: { expectedGeneration: generation, revisionId: candidateId, target },
      execute: executeValidateStorefrontSearchConfigurationWithAuthorization,
      idempotencyKey: `d26:groups:validate:${candidateId}:${yield* newId}`,
      phase,
      schema: ValidateStorefrontSearchConfigurationPayloadSchema,
      session,
      step: 'validate storefront groups',
    });
    if (validated.revisionId !== candidateId || validated.observedGeneration !== generation) {
      return yield* refuse('Validation did not name the exact draft and active generation.');
    }
    if (validated.outcome !== 'READY') {
      return yield* refuse(`Draft ${candidateId} not activated: ${validated.problems.join(', ')}.`);
    }
    const activated = yield* governedAction({
      audience,
      candidate: {
        expectedGeneration: generation,
        operation: { kind: 'ACTIVATE', revisionId: candidateId, validationId: validated.validationId },
        storefrontAppId: target.storefrontAppId,
      },
      execute: executeActivateStorefrontSearchConfigurationWithAuthorization,
      idempotencyKey: `d26:groups:activate:${validated.validationId}`,
      phase,
      schema: ActivateStorefrontSearchConfigurationPayloadSchema,
      session,
      step: 'activate storefront groups',
    });
    const after = yield* current(session);
    if (
      activated.revisionId !== candidateId ||
      activated.generation !== generation + 1 ||
      after.activationId !== activated.activationId ||
      after.generation !== activated.generation ||
      after.revisionId !== candidateId ||
      after.draftVersion !== draft.revisionNumber ||
      after.businessDefaultsVersion !== before.businessDefaultsVersion ||
      !sameOptions(after.options, enableGroups(before.options))
    ) {
      return yield* refuse(
        'Could not verify the exact activation and unchanged non-group settings. Inspect Search history.',
      );
    }
    return { generation: after.generation, revisionId: after.revisionId, state: 'activated and verified' };
  });

export const configureDemoGroups = (session: StaffSession, { apply, resumeRevision }: ActivationOptions) =>
  Effect.gen(function* configure() {
    const before = yield* current(session);
    const { draftVersion, generation, options, revisionId } = before;
    const baseVersion = Option.isSome(resumeRevision) ? draftVersion - 1 : draftVersion;
    const base = yield* revisionAt(session, baseVersion, draftVersion);
    if (base.revisionId !== revisionId || base.businessDefaultsVersion !== before.businessDefaultsVersion) {
      return yield* refuse('The tenant draft differs from the active revision. No draft will be replaced.');
    }
    if (yield* groupsEnabled(options)) {
      return { generation, revisionId, state: 'already enabled' };
    }
    const patch = yield* storefrontOverrides(before);
    if ((yield* demoFingerprint(before.businessDefaultsVersion, patch)) !== base.fingerprint) {
      return yield* refuse('Cannot reproduce the entire active revision. Refusing to replace custom layers.');
    }
    const enabled = enableGroups(patch);

    const expectedVersion = baseVersion + 1;
    let candidateId = Option.getOrUndefined(resumeRevision);
    if (candidateId === undefined) {
      if (!apply) {
        return { generation, revisionId, state: 'would enable categories and content' };
      }
      const saved = yield* governedAction({
        audience,
        candidate: { expectedDraftVersion: draftVersion, options: [{ ...target, options: enabled }], target },
        execute: executeSaveStorefrontSearchConfigurationDraftWithAuthorization,
        idempotencyKey: `d26:groups:save:${revisionId}:${generation}`,
        phase,
        schema: SaveStorefrontSearchConfigurationDraftPayloadSchema,
        session,
        step: 'save storefront groups',
      });
      if (saved.draftVersion !== expectedVersion || saved.revisionId === revisionId) {
        return yield* refuse('Search returned an unexpected draft revision.');
      }
      candidateId = saved.revisionId;
      yield* Console.log(`Saved draft ${candidateId}. If interrupted, use --apply --resume-revision ${candidateId}.`);
    }
    const draft = yield* revisionAt(session, expectedVersion);
    if (
      draft.revisionId !== candidateId ||
      draft.basedOnRevisionId !== revisionId ||
      draft.principalId !== session.principalId ||
      draft.editedSection !== 'OPTIONS' ||
      draft.editedTarget.kind !== target.kind ||
      draft.editedTarget.storefrontAppId !== target.storefrontAppId ||
      draft.businessDefaultsVersion !== before.businessDefaultsVersion ||
      draft.fingerprint !== (yield* demoFingerprint(before.businessDefaultsVersion, enabled))
    ) {
      return yield* refuse('The pending draft is not the exact Demo group edit.');
    }
    if (!apply) {
      return { generation, revisionId: candidateId, state: 'would validate and activate the pending edit' };
    }
    return yield* activate(session, before, draft);
  });

export const storefrontConfigurationCommand = Command.make(
  'storefront-configuration',
  {
    apply: Flag.Boolean('apply').pipe(
      Flag.withDescription('Save, validate and activate the verified edit.'),
      Flag.withDefault(false),
    ),
    inspect: Flag.Boolean('inspect').pipe(
      Flag.withDescription('Read DEV configuration and check the proposed edit without writing it (default).'),
      Flag.withDefault(false),
    ),
    resumeRevision: Flag.String('resume-revision').pipe(
      Flag.optional,
      Flag.withDescription('Exact previously saved D26 draft ID'),
    ),
  },
  (flags) =>
    Effect.gen(function* configureExistingDemo() {
      const home = yield* Config.String('HOME');
      const config = yield* loadConfig({
        accounts: `${home}/.config/ontos-dev/accounts.json`,
        devConfig: `${home}/.config/ontos-zerops/dev-config.json`,
        outPath: '/dev/null',
        storefrontApi: Option.none(),
        storefrontClient: `${home}/.config/ontos-dev/storefront-search-client.json`,
      });
      if (Option.isNone(config) || Option.isNone(config.value.storefrontClient)) {
        return yield* refuse('The DEV proof configuration and existing Storefront Client are required.');
      }
      const { accounts, demoTenant, shellOrigin } = config.value;
      const client = config.value.storefrontClient.value;
      if (
        shellOrigin !== 'https://ontos.web-revolution.cz' ||
        client.storefrontAppId !== target.storefrontAppId ||
        client.sellingLegalEntityId !== demoTenant.legalEntityId
      ) {
        return yield* refuse('Expected the existing DEV Demo storefront and selling company.');
      }
      const session = yield* signIn(phase, shellOrigin, accounts.owner);
      yield* Effect.addFinalizer(() => session.client.authentication.signOut({}).pipe(Effect.ignore));
      if (session.tenantId !== demoTenant.tenantId || session.principalId !== accounts.owner.principalId) {
        return yield* refuse('Expected the Demo owner in the Demo tenant.');
      }
      const result = yield* configureDemoGroups(session, flags);
      return yield* Console.log(
        `${target.storefrontAppId}: ${result.state}; generation ${result.generation}, revision ${result.revisionId}`,
      );
    }),
).pipe(
  Command.validate(({ apply, inspect }) =>
    apply && inspect ? Effect.fail(refuse('Choose either --inspect or --apply, not both.')) : Effect.void,
  ),
);

if (import.meta.main) {
  const services = Layer.mergeAll(
    NodeServices.layer,
    ProofRecorderLive,
    SecureRandom.layerWebCrypto,
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'manual' }),
  );
  const exit = await Effect.runPromiseExit(
    Effect.scoped(Command.run(storefrontConfigurationCommand, { version: '1.0.0' })).pipe(
      Effect.tapError((error) =>
        Console.error(
          Schema.is(ConfigurationRefused)(error) ? error.message : `Storefront configuration failed: ${error._tag}`,
        ),
      ),
      Effect.provide(services),
    ),
  );
  process.exitCode = Exit.isSuccess(exit) ? 0 : 1;
}
