import { Clock, Duration, Match, Effect, Option, Schema } from 'effect';
import { ActivateTenantSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/activate-tenant-search-configuration.ts';
import { executeActivateTenantSearchConfigurationWithAuthorization } from '../../verticals/commerce-search/src/api/activate-tenant-search-configuration-action-client.ts';
import { SaveTenantSearchConfigurationDraftPayloadSchema } from '../../verticals/commerce-search/shared/actions/save-search-configuration-draft.ts';
import { executeSaveTenantSearchConfigurationDraftWithAuthorization } from '../../verticals/commerce-search/src/api/save-tenant-search-configuration-draft-action-client.ts';
import { ValidateTenantSearchConfigurationPayloadSchema } from '../../verticals/commerce-search/shared/actions/validate-search-configuration.ts';
import { executeValidateTenantSearchConfigurationWithAuthorization } from '../../verticals/commerce-search/src/api/validate-tenant-search-configuration-action-client.ts';
import { MAX_DISCOVERY_CURSOR_AGE_MS } from '../../verticals/commerce-search/src/query/cursor.ts';
import { SearchOptionsSchema, optionsLayerKey } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import type { SearchOptionsPatch } from '../../verticals/commerce-search/shared/configuration/policy.ts';
import { governedAction } from '../search-local/owner-call.mts';
import type { StaffSession } from '../search-local/session.mts';
import { PEER_NEED } from './config.mts';
import type { PeerScope } from './config.mts';
import type { ConfigurationOwner, ActivateCandidate } from './configuration.mts';
import { judgeRestart } from './paging.mts';
import type { ProductPage } from './product-hits.mts';
import { pollPage, productPage, questionFor } from './product-hits.mts';
import { idempotencyKey, STOREFRONT_LOCALE } from './seed.mts';
import { askListing, attempt, note, preparing, readSettingsBaseline, saveLayer } from './settings.mts';
import type { SettingsInput, ActiveView, TenantOptionsSave } from './settings.mts';

const tenant = { kind: 'TENANT' } as const;
const shop = (storefrontAppId: string) => ({ kind: 'STOREFRONT', storefrontAppId }) as const;
const localized = (storefrontAppId: string) =>
  ({ kind: 'STOREFRONT_LOCALE', languageTag: STOREFRONT_LOCALE, storefrontAppId }) as const;
const limitPath = 'autocompleteLimits.products';
const sameOptions = Schema.toEquivalence(SearchOptionsSchema);
interface TenantActions {
  activate: (
    candidate: typeof ActivateTenantSearchConfigurationPayloadSchema.Encoded,
    step: string,
  ) => ReturnType<ConfigurationOwner['activate']>;
  save: (candidate: TenantOptionsSave, step: string) => ReturnType<ConfigurationOwner['save']>;
  validate: (
    candidate: typeof ValidateTenantSearchConfigurationPayloadSchema.Encoded,
    step: string,
  ) => ReturnType<ConfigurationOwner['validate']>;
}
export const tenantActions = (session: StaffSession, runId: string): TenantActions => {
  const action = (step: string) => ({
    audience: 'commerce-search',
    idempotencyKey: idempotencyKey({ runId }, `inherit ${step}`),
    phase: 'storefront' as const,
    session,
    step,
  });
  return {
    activate: (candidate, step) =>
      governedAction({
        ...action(step),
        candidate,
        execute: executeActivateTenantSearchConfigurationWithAuthorization,
        schema: ActivateTenantSearchConfigurationPayloadSchema,
      }),
    save: (candidate, step) =>
      governedAction({
        ...action(step),
        candidate,
        execute: executeSaveTenantSearchConfigurationDraftWithAuthorization,
        schema: SaveTenantSearchConfigurationDraftPayloadSchema,
      }),
    validate: (candidate, step) =>
      governedAction({
        ...action(step),
        candidate,
        execute: executeValidateTenantSearchConfigurationWithAuthorization,
        schema: ValidateTenantSearchConfigurationPayloadSchema,
      }),
  };
};
type Input = SettingsInput & {
  readonly english: ConfigurationOwner['current'];
  readonly observers?: { readonly storefront?: SettingsInput['read']; readonly tenant?: SettingsInput['read'] };
  readonly tenant: TenantActions;
};
const limit = (products: number) => ({ autocompleteLimits: { products } });
const inherited = 'inherit Tenant limit';
const zero = 'zero storefront limit';
const language = 'isolate language';
const overridden = 'storefront override';
const reset = 'RESET storefront';
const restoreTenant = 'restore Tenant';
const restoreShop = 'restore storefront';
const cursorStep = 'old listing cursor';
const REPLAY_INTERVAL = Duration.seconds(1);
interface Change {
  readonly label: string;
  readonly layer?: SearchOptionsPatch;
  readonly rollback?: string;
}
const operationFor = (
  rollback: string | undefined,
  layer: SearchOptionsPatch | undefined,
  revisionId: string,
  validationId: string,
): ActivateCandidate['operation'] => {
  if (rollback !== undefined) {
    return { activationId: rollback, kind: 'ROLLBACK', validationId };
  }
  return layer ? { kind: 'ACTIVATE', revisionId, validationId } : { kind: 'RESET' };
};
const activated = (
  after: Effect.Success<ConfigurationOwner['current']>,
  active: Effect.Success<ReturnType<ConfigurationOwner['activate']>>,
  expectedGeneration: number,
  revisionId: string,
  draftVersion: number,
) =>
  'activationId' in after &&
  after.activationId === active.activationId &&
  after.generation === expectedGeneration + 1 &&
  active.generation === after.generation &&
  active.revisionId === revisionId &&
  after.revisionId === revisionId &&
  after.draftVersion === draftVersion;
/** Only a profile or group generation still preparing leaves DEV not ready; any other refusal fails, and so does a restore. */
const refusedVerdict = (
  label: string,
  { outcome, problems }: Effect.Success<ReturnType<ConfigurationOwner['validate']>>,
) => (outcome === 'BLOCKED' && preparing(problems) && !label.startsWith('restore') ? 'BLOCKED' : 'FAIL');
const isTenantChange = (label: string) => label === inherited || label === restoreTenant;
const transition = (input: Input, { label, layer, rollback }: Change, start?: ActiveView) =>
  Effect.gen(function* change() {
    const expected = 'save and validate this draft READY, then activate it at the next generation';
    const current = start ? Option.some(start) : yield* attempt(label, expected, input.owner.current);
    if (Option.isNone(current)) {
      return false;
    }
    const { draftVersion: expectedDraftVersion, generation: expectedGeneration } = current.value;
    const storefront = shop(input.storefrontAppId);
    const isTenant = isTenantChange(label);
    const saveStep = `${label}: save`;
    const save = () => {
      if (isTenant) {
        return input.tenant.save(
          { expectedDraftVersion, options: layer ? [{ ...tenant, options: layer }] : [], target: tenant },
          saveStep,
        );
      }
      if (label === language && layer) {
        return input.owner.save(
          {
            expectedDraftVersion,
            options: [{ ...localized(input.storefrontAppId), options: layer }],
            target: storefront,
          },
          saveStep,
        );
      }
      return layer
        ? saveLayer(input, layer)(expectedDraftVersion, saveStep)
        : input.owner.save({ expectedDraftVersion, options: [], target: storefront }, saveStep);
    };
    const saved = yield* attempt(label, expected, save());
    if (Option.isNone(saved)) {
      return false;
    }
    const { draftVersion, revisionId } = saved.value;
    const validateStep = `${label}: validate`;
    const validation = yield* attempt(
      label,
      expected,
      isTenant
        ? input.tenant.validate({ expectedGeneration, revisionId, target: tenant }, validateStep)
        : input.owner.validate({ expectedGeneration, revisionId, target: storefront }, validateStep),
    );
    if (Option.isNone(validation)) {
      return false;
    }
    const result = validation.value;
    if (
      result.outcome !== 'READY' ||
      result.revisionId !== revisionId ||
      result.observedGeneration !== expectedGeneration ||
      draftVersion !== expectedDraftVersion + 1
    ) {
      yield* note(label, refusedVerdict(label, result), expected, {
        outcome: result.outcome,
        problems: result.problems.join(','),
      });
      return false;
    }
    const { validationId } = result;
    const operation: ActivateCandidate['operation'] = operationFor(rollback, layer, revisionId, validationId);
    const step = `${label}: activate`;
    const activate = () =>
      isTenant
        ? input.tenant.activate({ expectedGeneration, operation }, step)
        : input.owner.activate({ expectedGeneration, operation, storefrontAppId: input.storefrontAppId }, step);
    const active = yield* attempt(label, expected, activate());
    if (Option.isNone(active)) {
      return false;
    }
    if (label === inherited) {
      const replay = yield* attempt('replay Tenant activation', expected, activate());
      if (Option.isNone(replay)) {
        return false;
      }
      const same =
        replay.value.generation === active.value.generation &&
        replay.value.activationId === active.value.activationId &&
        replay.value.revisionId === revisionId;
      yield* note('replay Tenant activation', same ? 'PASS' : 'FAIL', 'same activation and generation');
    }
    const after = yield* attempt(label, expected, input.owner.current);
    if (Option.isNone(after)) {
      return false;
    }
    const ok = activated(after.value, active.value, expectedGeneration, revisionId, draftVersion);
    yield* note(label, ok ? 'PASS' : 'FAIL', expected, { generation: active.value.generation });
    return ok;
  });
const suggestions = (input: Input, query: string, products: number) =>
  pollPage(
    input.read,
    'suggestions',
    questionFor('suggestions', query),
    ({ hits }) => ({
      fields: { products: hits.length },
      passes: hits.length === products && new Set(hits.map((hit) => hit.productId)).size === products,
    }),
    input.timeout,
  );
const verify = (input: Input, label: string, query: string, products: number) =>
  Effect.gen(function* observe() {
    const step = `${label}: effective and live`;
    const target = label === overridden || label === zero ? shop(input.storefrontAppId) : tenant;
    const expected = `${products} Product suggestions from ${target.kind} at this revision`;
    const found = yield* attempt(step, expected, input.owner.current);
    if (Option.isNone(found)) {
      return;
    }
    const view = found.value;
    const origin = view.provenance[limitPath];
    const live = yield* suggestions(input, query, products);
    const ok =
      'activationId' in view &&
      view.scope.tenantId === input.tenantId &&
      view.scope.storefrontAppId === input.storefrontAppId &&
      view.scope.languageTag === STOREFRONT_LOCALE &&
      view.options.autocompleteLimits.products === products &&
      origin?.kind === target.kind &&
      origin.layerKey === optionsLayerKey(target) &&
      String(origin.revisionId) === view.revisionId &&
      live.passes;
    yield* note(step, ok ? 'PASS' : 'FAIL', expected, live.fields);
  });
/** A listing cursor that pages now: its page holds one other Product than the first page of the same question. */
const openCursor = (input: Input, body: { readonly limit: 1; readonly locale: string; readonly query: string }) =>
  Effect.gen(function* pageOnce() {
    const page = yield* askListing(input.read, body, input.timeout);
    if (Option.isNone(page) || page.value.nextCursor === undefined || page.value.items.length !== 1) {
      return Option.none<string>();
    }
    const cursor = page.value.nextCursor;
    const next = yield* askListing(input.read, { ...body, cursor }, input.timeout);
    const pages =
      Option.isSome(next) &&
      next.value.items.length === 1 &&
      next.value.items[0]?.productId !== page.value.items[0]?.productId;
    return pages ? Option.some(cursor) : Option.none<string>();
  });
const witness = (input: Input) =>
  Effect.gen(function* findWitness() {
    for (const query of input.queries) {
      const body = { limit: 1, locale: STOREFRONT_LOCALE, query } as const;
      if (Option.isSome(yield* openCursor(input, body))) {
        const live = productPage('suggestions', yield* input.read('suggestions', questionFor('suggestions', query)));
        if (Option.isSome(live) && new Set(live.value.hits.map((hit) => hit.productId)).size >= 3) {
          return { body, count: live.value.hits.length };
        }
      }
    }
    return null;
  });
const restored = (input: Input, original: ActiveView, fingerprint: string) =>
  Effect.gen(function* verifyRestore() {
    const step = 'inheritance: original fingerprint and active draft restored';
    const expected = 'original effective options and fingerprint at the active draft head';
    const after = yield* attempt(step, expected, input.owner.current);
    if (Option.isNone(after)) {
      return;
    }
    const view = after.value;
    const head = yield* attempt(step, expected, input.owner.revision(view.draftVersion));
    if (Option.isNone(head)) {
      return;
    }
    const ok =
      'activationId' in view &&
      view.businessDefaultsVersion === original.businessDefaultsVersion &&
      sameOptions(original.options, view.options) &&
      Option.exists(head.value, (item) => item.revisionId === view.revisionId && item.fingerprint === fingerprint);
    yield* note(step, ok ? 'PASS' : 'FAIL', expected);
  });
const productIds = (page: ProductPage) => page.hits.map((hit) => hit.productId);
const sameIds = (before: readonly string[]) => (ids: readonly string[]) =>
  ids.length === before.length && ids.every((id, i) => before[i] === id);
/**
 * Snapshots another storefront's or Tenant's ordered Product suggestions for the witness query, when it answers at
 * least `least` distinct Products, and answers the later comparison: the same Products in the same order.
 */
const watchPeer = (read: SettingsInput['read'] | undefined, scope: PeerScope, query: string, least: number) =>
  Effect.gen(function* watchOne() {
    const step = `isolate ${scope}`;
    const expected = `${PEER_NEED[scope]} with ${least} Product suggestions for --existing-query`;
    if (!read) {
      yield* note(step, 'BLOCKED', expected);
      return Effect.void;
    }
    const snapshot = Effect.suspend(() => read('suggestions', questionFor('suggestions', query))).pipe(
      Effect.map((answer) => Option.map(productPage('suggestions', answer), productIds)),
    );
    const before = yield* snapshot;
    if (Option.isNone(before) || new Set(before.value).size < least) {
      yield* note(step, 'BLOCKED', expected);
      return Effect.void;
    }
    return snapshot.pipe(
      Effect.flatMap((after) =>
        note(
          step,
          Option.exists(after, sameIds(before.value)) ? 'PASS' : 'FAIL',
          'unchanged ordered Product suggestions',
          {
            after: Option.match(after, { onNone: () => -1, onSome: (ids) => ids.length }),
            before: before.value.length,
          },
        ),
      ),
    );
  });
const languageCheck = (input: Input) =>
  Effect.gen(function* languageOverride() {
    const expected = 'Czech typo switch off, English options unchanged';
    const before = yield* attempt(language, expected, input.english);
    if (Option.isNone(before)) {
      return;
    }
    if (!before.value.options.typoEnabled || before.value.scope.languageTag !== 'en') {
      yield* note(language, 'BLOCKED', 'English scope with typos enabled');
      return;
    }
    if (!(yield* transition(input, { label: language, layer: { typoEnabled: false } }))) {
      return;
    }
    const after = yield* attempt(language, expected, input.english);
    const local = yield* attempt(language, expected, input.owner.current);
    if (Option.isNone(after) || Option.isNone(local)) {
      return;
    }
    const ok =
      after.value.scope.languageTag === 'en' &&
      sameOptions(before.value.options, after.value.options) &&
      !local.value.options.typoEnabled &&
      local.value.provenance['typoEnabled']?.kind === 'STOREFRONT_LOCALE';
    yield* note(language, ok ? 'PASS' : 'FAIL', expected);
  });
const conflictStep = 'refuse incompatible Tenant sort';
const conflictShop = 'restrict storefront sorts';
const conflictCheck = (input: Input) =>
  Effect.gen(function* conflict() {
    if (!(yield* transition(input, { label: conflictShop, layer: { allowedSorts: ['RELEVANCE'] } }))) {
      return;
    }
    const expected = 'INVALID_OPTIONS and refused activation without changing draft head or live revision';
    const before = yield* attempt(conflictStep, expected, input.owner.current);
    if (Option.isNone(before)) {
      return;
    }
    const { draftVersion: expectedDraftVersion, generation: expectedGeneration } = before.value;
    const saved = yield* attempt(
      conflictStep,
      expected,
      input.tenant.save(
        {
          expectedDraftVersion,
          options: [{ ...tenant, options: { ...limit(2), defaultSort: 'TITLE_ASC' } }],
          target: tenant,
        },
        'save conflicting sort',
      ),
    );
    if (Option.isNone(saved)) {
      return;
    }
    const { draftVersion, revisionId } = saved.value;
    const validation = yield* attempt(
      conflictStep,
      expected,
      input.tenant.validate({ expectedGeneration, revisionId, target: tenant }, 'validate conflicting sort'),
    );
    if (Option.isNone(validation)) {
      return;
    }
    const { outcome, problems, validationId } = validation.value;
    const refused = yield* input.tenant
      .activate({ expectedGeneration, operation: { kind: 'ACTIVATE', revisionId, validationId } }, conflictStep)
      .pipe(
        Effect.match({
          onFailure: ({ outcome: error }) =>
            Match.value(error).pipe(
              Match.tag('OwnerRefused', () => true),
              Match.orElse(() => false),
            ),
          onSuccess: () => false,
        }),
      );
    const after = yield* attempt(conflictStep, expected, input.owner.current);
    if (Option.isNone(after)) {
      return;
    }
    const ok =
      outcome === 'BLOCKED' &&
      problems.includes('INVALID_OPTIONS') &&
      refused &&
      after.value.generation === expectedGeneration &&
      after.value.draftVersion === draftVersion &&
      'revisionId' in after.value &&
      'revisionId' in before.value &&
      after.value.revisionId === before.value.revisionId &&
      sameOptions(before.value.options, after.value.options);
    yield* note(conflictStep, ok ? 'PASS' : 'FAIL', expected, { outcome, refused });
  });
/** Replays the old cursor until Search asks to restart or the freshness bound passes; the last answer is judged. */
const replayCursor = (
  input: Input,
  body: { readonly limit: 1; readonly locale: string; readonly query: string },
  cursor: string,
) =>
  Effect.gen(function* replay() {
    const started = yield* Clock.currentTimeMillis;
    for (;;) {
      const answer = yield* input.read('listing', { ...body, cursor });
      const restart = judgeRestart(answer);
      const elapsedMs = (yield* Clock.currentTimeMillis) - started;
      if (
        restart.verdict === 'PASS' ||
        elapsedMs + Duration.toMillis(REPLAY_INTERVAL) >= Duration.toMillis(input.timeout)
      ) {
        return { answer, restart };
      }
      yield* Effect.sleep(REPLAY_INTERVAL);
    }
  });
const cursorChange = (
  input: Input,
  body: { readonly limit: 1; readonly locale: string; readonly query: string },
  change: Change,
  step: string,
) =>
  Effect.gen(function* cursorProof() {
    // A cursor that pages right before the configuration activation and is refused once the activation is live, well
    // within its lifetime, was refused for the activation and not because it expired.
    const cursor = yield* openCursor(input, body);
    const issued = yield* Clock.currentTimeMillis;
    if (!(yield* transition(input, change))) {
      return;
    }
    if (change.label === reset) {
      yield* verify(input, reset, body.query, 2);
    } else {
      const effective = yield* attempt(step, 'changed effective policy', input.owner.current);
      if (Option.isNone(effective)) {
        return;
      }
      const { options } = effective.value;
      const wanted = change.layer ?? {};
      const ok =
        (wanted.variantPolicy === undefined || options.variantPolicy === wanted.variantPolicy) &&
        (wanted.priceAvailabilityPolicy === undefined ||
          options.priceAvailabilityPolicy === wanted.priceAvailabilityPolicy) &&
        (wanted.facetSelections === undefined ||
          options.facetSelections.some((item) => item.key.kind === 'BRAND' && !item.enabled));
      if (!ok) {
        yield* note(step, 'FAIL', 'effective policy changed');
        return;
      }
    }
    const restartExpected = '409 SEARCH_RESTART_REQUIRED for a cursor that paged right before the activation';
    if (Option.isNone(cursor)) {
      yield* note(step, 'BLOCKED', restartExpected, { pagedBeforeActivation: false });
      return;
    }
    const { answer, restart } = yield* replayCursor(input, body, cursor.value);
    const ageMs = (yield* Clock.currentTimeMillis) - issued;
    const verdict = ageMs < MAX_DISCOVERY_CURSOR_AGE_MS ? restart.verdict : 'BLOCKED';
    yield* note(step, verdict, restartExpected, {
      ...restart.fields,
      ageMs: Math.round(ageMs),
      status: answer.status ?? 0,
    });
  });
const staleSave = (input: Input, oldVersion: number) =>
  Effect.gen(function* concurrent() {
    const step = 'reject stale draft save';
    const expected = 'STALE_DRAFT and unchanged draft and activation';
    const before = yield* attempt(step, expected, input.owner.current);
    if (Option.isNone(before)) {
      return;
    }
    const refused = yield* saveLayer(input, limit(1))(oldVersion, step).pipe(
      Effect.match({
        onFailure: ({ outcome }) =>
          Match.value(outcome).pipe(
            Match.tag('OwnerRefused', ({ reason }) => reason.includes('STALE_DRAFT')),
            Match.orElse(() => false),
          ),
        onSuccess: () => false,
      }),
    );
    const after = yield* attempt(step, expected, input.owner.current);
    if (Option.isNone(after)) {
      return;
    }
    const ok =
      refused &&
      before.value.draftVersion === after.value.draftVersion &&
      before.value.generation === after.value.generation &&
      sameOptions(before.value.options, after.value.options);
    yield* note(step, ok ? 'PASS' : 'FAIL', expected, { refused });
  });
export const runInheritance = (input: Input) =>
  Effect.gen(function* inheritance() {
    const baseline = yield* readSettingsBaseline(input, 'inheritance');
    if (Option.isNone(baseline)) {
      return;
    }
    const { head, layer, view } = baseline.value;
    if (
      !view.options.autocompleteEnabled ||
      layer.autocompleteLimits?.products !== undefined ||
      view.options.autocompleteLimits.products <= 2
    ) {
      yield* note(inherited, 'BLOCKED', 'enabled autocomplete with inherited Product limit above two');
      return;
    }
    const found = yield* witness(input);
    if (!found) {
      yield* note(
        inherited,
        'BLOCKED',
        '--existing-query with three distinct Guest Product suggestions and a working listing cursor',
      );
      return;
    }
    const { body, count } = found;
    let shopTouched = false;
    yield* Effect.acquireUseRelease(
      Effect.succeed(view),
      () =>
        Effect.gen(function* apply() {
          // Another Tenant must keep its answer through both changes, so it is read before the Tenant change and
          // needs three Products for the Tenant limit of two to show; another storefront of this Tenant inherits that
          // limit, so it is read after it and needs two for the storefront limit of one to show.
          const otherTenant = yield* watchPeer(input.observers?.tenant, 'tenant', body.query, 3);
          if (!(yield* transition(input, { label: inherited, layer: limit(2) }, view))) {
            return;
          }
          yield* verify(input, inherited, body.query, 2);
          shopTouched = true;
          yield* staleSave(input, view.draftVersion);
          const otherShop = yield* watchPeer(input.observers?.storefront, 'storefront', body.query, 2);
          if (!(yield* transition(input, { label: overridden, layer: limit(1) }))) {
            return;
          }
          yield* verify(input, overridden, body.query, 1);
          yield* otherTenant;
          yield* otherShop;
          yield* cursorChange(input, body, { label: reset }, cursorStep);
          yield* languageCheck(input);
          if (!(yield* transition(input, { label: 'clear Czech language override' }))) {
            return;
          }
          // Each layer adds one policy to the previous one, so each cursor is refused for its own change.
          const variant = { variantPolicy: 'BROAD_PRODUCT' } as const;
          const price = { ...variant, priceAvailabilityPolicy: 'PRODUCT_LEVEL' } as const;
          const facet = { ...price, facetSelections: [{ enabled: false, key: { kind: 'BRAND' } }] } as const;
          yield* cursorChange(input, body, { label: 'change variant policy', layer: variant }, 'variant policy cursor');
          yield* cursorChange(input, body, { label: 'change price policy', layer: price }, 'price policy cursor');
          yield* cursorChange(input, body, { label: 'disable Brand facet', layer: facet }, 'Brand facet cursor');
          if (yield* transition(input, { label: zero, layer: limit(0) })) {
            yield* verify(input, zero, body.query, 0);
          }
          yield* conflictCheck(input);
        }),
      () =>
        Effect.gen(function* undo() {
          const now = yield* attempt(
            'inheritance: check before restore',
            'current draft and activation',
            input.owner.current,
          );
          if (
            Option.isSome(now) &&
            now.value.draftVersion === view.draftVersion &&
            now.value.generation === view.generation
          ) {
            yield* restored(input, view, head.fingerprint);
            return;
          }
          yield* transition(input, { label: restoreTenant });
          if (shopTouched) {
            yield* transition(input, { label: restoreShop, layer, rollback: view.activationId });
          }
          yield* restored(input, view, head.fingerprint);
          const original = yield* suggestions(input, body.query, count);
          yield* note(
            'inheritance: restored live suggestions',
            original.passes ? 'PASS' : 'FAIL',
            `original ${count} Product suggestions`,
            original.fields,
          );
        }),
    );
  });
