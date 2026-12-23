import { liveConfigurationOwner } from './configuration.mts';
import { liveLexiconOwner } from './lexicon.mts';
import type { LexiconOwner } from './lexicon.mts';
import { STOREFRONT_LOCALE } from './seed.mts';
import { Effect, Option } from 'effect';
import type { Duration } from 'effect';

import type { StaffSession } from '../search-local/session.mts';
import { isolationPeer } from './config.mts';
import { runInheritance, tenantActions } from './configuration-inheritance.mts';
import { runDictionaryCheck } from './dictionary.mts';
import { runRankingChecks, runPinCheck } from './pin.mts';
import { runPreviewCheck } from './preview.mts';
import {
  liveSettingsOwner,
  liveTenantSortOwner,
  note,
  readSettingsBaseline,
  checkTenantTitle,
  runSettingsChange,
  saveLayer,
} from './settings.mts';
import type { Expected, SettingsInput } from './settings.mts';
import { TYPO_WORD, WORD_FORM } from './language.mts';
import { orderQuery, priorityWord, rankWord, textProductSpecs } from './text-proof.mts';
import { descriptionWord } from './text-products.mts';
import { hasCurrentCode, productPage, questionFor, textMechanisms } from './product-hits.mts';
import type { ProductHit, ProductPage } from './product-hits.mts';
import { runSortAndFacetCheck } from './sort-facets.mts';
import type { PinnedConfig } from './storefront.mts';
import { openGuestReader } from './storefront.mts';

/*
 * The settings checks on the Demo storefront, after the configuration lifecycle, as demo-owner and observed through a
 * Guest reader of the run's Storefront Client: preview readiness (read-only), then the default sort and Brand facet,
 * then a Pin. Each change is rolled back and the rollback verified before the next one reads its own baseline.
 */

interface SettingsProofInput {
  readonly actor: Option.Option<StaffSession>;
  readonly config: PinnedConfig;
  /** `--existing-query`: words that find records already in the OntOS Demo tenant. */
  readonly queries: readonly string[];
  readonly runId: string;
  readonly timeout: Duration.Duration;
  readonly token: string;
}

const description = 'PRODUCT_DESCRIPTION';
const listing = (input: SettingsInput, query: string) =>
  input.read('listing', questionFor('listing', query)).pipe(Effect.map((answer) => productPage('listing', answer)));
const onlyHit = (page: Option.Option<ProductPage>) =>
  page.pipe(
    Option.flatMap((value) =>
      value.complete && value.hits.length === 1 ? Option.fromNullishOr(value.hits[0]) : Option.none(),
    ),
  );
const absent = (page: Option.Option<ProductPage>) =>
  Option.exists(page, (value) => value.complete && value.hits.length === 0);
const matchesDescription = (hit: ProductHit) =>
  hit.matches.some((match) => match.kind === 'text' && match.field === description);
const observeDescription =
  (input: SettingsInput, marker: string, query: string, productId: string) => (expected: Expected) =>
    Effect.gen(function* inspectDescription() {
      const page = yield* listing(input, query);
      const visible = Option.exists(onlyHit(page), (hit) => hit.productId === productId && matchesDescription(hit));
      const control = Option.exists(onlyHit(yield* listing(input, marker)), (hit) => hit.productId === productId);
      return { fields: { control, visible }, matches: control && (expected === 'original' ? visible : absent(page)) };
    });
const checkDescription = (input: SettingsInput, marker: string) =>
  Effect.gen(function* descriptionSetting() {
    const label = 'description matching';
    const found = yield* readSettingsBaseline(input, label);
    if (Option.isNone(found)) {
      return;
    }
    const { layer, view } = found.value;
    const query = descriptionWord(marker);
    const witness = onlyHit(yield* listing(input, query));
    const field = view.options.fields.find((item) => item.key.kind === description);
    if (field?.enabled !== true || Option.isNone(witness) || !matchesDescription(witness.value)) {
      yield* note(
        label,
        'BLOCKED',
        'enabled PRODUCT_DESCRIPTION and the run word Product matching its description-only word',
      );
      return;
    }
    const { productId } = witness.value;
    const fields = layer.fields ?? [];
    const patch = { ...fields.find((item) => item.key.kind === description), enabled: false, key: field.key };
    const observe = observeDescription(input, marker, query, productId);
    if (!(yield* observe('original')).fields.control) {
      yield* note(label, 'BLOCKED', 'the same run Product found by its title marker');
      return;
    }
    yield* runSettingsChange(input, label, found.value, {
      apply: saveLayer(input, { ...layer, fields: [...fields.filter((item) => item.key.kind !== description), patch] }),
      describe: 'disables description matching only',
      observe,
      revert: saveLayer(input, layer),
    });
  });
const observeTypo =
  (input: SettingsInput, marker: string, typoQuery: string, productId: string) => (expected: Expected) =>
    Effect.gen(function* inspectTypo() {
      const page = yield* listing(input, typoQuery);
      const typo = Option.exists(
        onlyHit(page),
        (hit) => hit.productId === productId && textMechanisms(hit).includes('TYPO'),
      );
      const morphology = Option.exists(
        onlyHit(yield* listing(input, `${WORD_FORM} ${marker}`)),
        (hit) => hit.productId === productId && textMechanisms(hit).includes('MORPHOLOGY'),
      );
      return { fields: { morphology, typo }, matches: morphology && (expected === 'original' ? typo : absent(page)) };
    });
const checkTypo = (input: SettingsInput, marker: string) =>
  Effect.gen(function* typoSetting() {
    const label = 'typo matching';
    const found = yield* readSettingsBaseline(input, label);
    if (Option.isNone(found)) {
      return;
    }
    const { layer, view } = found.value;
    const typoQuery = `${TYPO_WORD} ${marker}`;
    const witness = onlyHit(yield* listing(input, typoQuery));
    if (!view.options.typoEnabled || Option.isNone(witness) || !textMechanisms(witness.value).includes('TYPO')) {
      yield* note(label, 'BLOCKED', 'enabled typo matching and the run word Product with a TYPO reason');
      return;
    }
    const { productId } = witness.value;
    const observe = observeTypo(input, marker, typoQuery, productId);
    if (!(yield* observe('original')).fields.morphology) {
      yield* note(label, 'BLOCKED', 'the same run Product with a MORPHOLOGY reason');
      return;
    }
    yield* runSettingsChange(input, label, found.value, {
      apply: saveLayer(input, { ...layer, typoEnabled: false }),
      describe: 'disables typo matching but keeps Czech morphology',
      observe,
      revert: saveLayer(input, layer),
    });
  });
export const runFieldChecks = (input: SettingsInput) =>
  Effect.gen(function* fieldChecks() {
    const word = textProductSpecs(input.token).find((spec) => spec.key === 'word');
    if (!word) {
      yield* note('field checks', 'BLOCKED', 'word Product fixture');
      return;
    }
    yield* checkDescription(input, word.servedBy);
    yield* checkTypo(input, word.servedBy);
  });

const rankReasons = (priority: boolean) => (page: ProductPage) => {
  const [a, b] = page.hits;
  if (!a || !b) {
    return false;
  }
  return (
    [a, b].some((hit) =>
      hit.matches.some(
        (match) => match.kind === 'text' && match.field === 'PRODUCT_TITLE' && match.mechanism === 'DIRECT',
      ),
    ) &&
    [a, b].some((hit) =>
      hit.matches.some(
        (match) => match.kind === 'text' && (priority ? match.mechanism === 'TYPO' : match.field === description),
      ),
    )
  );
};
const exactTitle = (hit: ProductHit) =>
  hit.matches.some((match) => match.kind === 'text' && match.mechanism === 'EXACT_TITLE');
/** The code Product's current SKU still ranks it above the Product titled exactly the code (#1765). */
const protectedFirst = (input: SettingsInput, codeId: string) =>
  listing(input, orderQuery(input.token)).pipe(
    Effect.map((page) =>
      Option.exists(
        page,
        ({ hits: [first, ...rest] }) =>
          first?.productId === codeId && hasCurrentCode(first, 'SKU') && rest.some(exactTitle),
      ),
    ),
  );
const rankCheck = (input: SettingsInput, priority: boolean) =>
  Effect.gen(function* rank() {
    const label = priority ? 'text tier priority' : 'field weights';
    const baseline = yield* readSettingsBaseline(input, label);
    if (Option.isNone(baseline)) {
      return;
    }
    const { layer, view } = baseline.value;
    const query = priority ? priorityWord(input.token) : rankWord(input.token);
    const start = yield* listing(input, query);
    const expected = 'two run Products with distinct matching reasons';
    if (Option.isNone(start) || !start.value.complete || start.value.hits.length !== 2) {
      yield* note(label, 'BLOCKED', expected);
      return;
    }
    const [first, second] = start.value.hits;
    const reasons = rankReasons(priority);
    if (
      !first ||
      !second ||
      !reasons(start.value) ||
      !first.matches.some((m) => m.kind === 'text' && m.mechanism === 'DIRECT' && m.field === 'PRODUCT_TITLE')
    ) {
      yield* note(label, 'BLOCKED', expected);
      return;
    }
    // The code Product holds the title word of the weights question and the misspelt word of the priority question.
    const codeId = priority ? second.productId : first.productId;
    if (!(yield* protectedFirst(input, codeId))) {
      yield* note(label, 'BLOCKED', 'the code Product first by its current SKU above the exact-title Product');
      return;
    }
    const tiers = view.options.tierOrder.map((tier) => {
      if (tier === 'direct') {
        return 'typo' as const;
      }
      return tier === 'typo' ? ('direct' as const) : tier;
    });
    const patch = priority ? { tierOrder: tiers } : { classWeights: { ...layer.classWeights, A: 1, D: 1000 } };
    const observe = (state: Expected) =>
      Effect.gen(function* order() {
        const page = yield* listing(input, query);
        const [a, b] = state === 'changed' ? [second, first] : [first, second];
        const matches =
          Option.isSome(page) &&
          page.value.complete &&
          page.value.hits.length === 2 &&
          page.value.hits[0]?.productId === a.productId &&
          page.value.hits[1]?.productId === b.productId &&
          reasons(page.value);
        const code = yield* protectedFirst(input, codeId);
        return { fields: { code, matches }, matches: matches && code };
      });
    yield* runSettingsChange(input, label, baseline.value, {
      apply: saveLayer(input, { ...layer, ...patch }),
      describe: 'reverses the two run Products with matching reasons and keeps the current SKU first',
      observe,
      revert: saveLayer(input, layer),
    });
  });
export const runRanking = (input: SettingsInput) =>
  Effect.gen(function* ranking() {
    yield* rankCheck(input, false);
    yield* rankCheck(input, true);
  });
const term = 'barracuda';
const spellings = [term, 'barxacuda', 'baxxacuda', 'bxxxacuda'];
const budgetObservation = (input: SettingsInput, marker: string, id: string, budget: number) =>
  Effect.gen(function* observeBudget() {
    let matches = true;
    for (const [distance, word] of spellings.entries()) {
      const page = yield* listing(input, `${word} ${marker}`);
      const found = onlyHit(page);
      const hit =
        Option.isSome(found) &&
        found.value.productId === id &&
        found.value.matches.some(
          (m) =>
            m.kind === 'text' && m.field === 'PRODUCT_TITLE' && m.mechanism === (distance === 0 ? 'DIRECT' : 'TYPO'),
        );
      matches &&= distance <= budget ? hit : absent(page);
    }
    return { fields: { budget, matches }, matches };
  });
const budgetCheck = (
  input: SettingsInput,
  lexicon: LexiconOwner['saveLexicon'],
  marker: string,
  budget: 0 | 1 | 2 | 'exception',
) =>
  Effect.gen(function* checkBudget() {
    const label = `typo budget ${budget}`;
    const baseline = yield* readSettingsBaseline(input, label);
    if (Option.isNone(baseline)) {
      return;
    }
    const { layer, view } = baseline.value;
    const control = onlyHit(yield* listing(input, marker));
    if (Option.isNone(control) || !view.options.typoEnabled || view.options.typoBudgets.long !== 2) {
      yield* note(label, 'BLOCKED', 'run word Product and enabled two-edit long typos');
      return;
    }
    const target = { kind: 'STOREFRONT', storefrontAppId: input.storefrontAppId } as const;
    const rule = {
      kind: 'TYPO_EXCEPTION',
      languageTag: STOREFRONT_LOCALE,
      revision: '1',
      ruleId: `exception-${input.token}`,
      term,
    } as const;
    const exception = budget === 'exception';
    const changed = exception ? 0 : budget;
    yield* runSettingsChange(input, label, baseline.value, {
      apply: exception
        ? (expectedDraftVersion, step) =>
            lexicon({ changes: [{ kind: 'ADD', rule }], expectedDraftVersion, target }, step)
        : saveLayer(input, { ...layer, typoBudgets: { ...layer.typoBudgets, long: budget } }),
      describe: `enforces ${budget} on the long run term`,
      observe: (state) => budgetObservation(input, marker, control.value.productId, state === 'original' ? 2 : changed),
      revert: exception
        ? (expectedDraftVersion, step) => lexicon({ changes: [], expectedDraftVersion, target }, step)
        : saveLayer(input, layer),
    });
  });
export const runBudgets = (input: SettingsInput, save: LexiconOwner['saveLexicon']) =>
  Effect.gen(function* budgets() {
    const word = textProductSpecs(input.token).find((spec) => spec.key === 'word');
    if (word) {
      for (const budget of [0, 1, 2, 'exception'] as const) {
        yield* budgetCheck(input, save, word.servedBy, budget);
      }
    }
  });
interface Observers {
  storefront?: SettingsInput['read'];
  tenant?: SettingsInput['read'];
}
export const runSettingsProof = (input: SettingsProofInput) =>
  Effect.gen(function* settingsProof() {
    const step = 'preview, sort, facet and pin settings';
    const expected = 'demo-owner signed in and the Demo Storefront Client with a token';
    if (Option.isNone(input.actor) || Option.isNone(input.config.storefrontClient)) {
      yield* note(step, 'BLOCKED', expected);
      return;
    }
    const client = input.config.storefrontClient.value;
    const guest = yield* openGuestReader(input.config, client);
    if (Option.isNone(guest)) {
      yield* note(step, 'BLOCKED', expected);
      return;
    }
    const session = input.actor.value;
    const settings = {
      owner: liveSettingsOwner(session, input.runId, client),
      queries: input.queries,
      read: guest.value,
      storefrontAppId: client.storefrontAppId,
      tenantId: session.tenantId,
      timeout: input.timeout,
      token: input.token,
    };
    const observers: Observers = {};
    for (const scope of ['storefront', 'tenant'] as const) {
      const peer = isolationPeer(input.config, client, scope);
      const reader = Option.isSome(peer) ? yield* openGuestReader(input.config, peer.value, scope) : Option.none();
      if (Option.isSome(reader)) {
        observers[scope] = reader.value;
      }
    }
    yield* runInheritance({
      ...settings,
      english: liveConfigurationOwner(session, input.runId, client.storefrontAppId, 'en').current,
      observers,
      tenant: tenantActions(session, input.runId),
    });
    yield* runFieldChecks(settings);
    yield* runRanking(settings);
    yield* runBudgets(settings, liveLexiconOwner(session, `${input.runId}:budget`, client.storefrontAppId).saveLexicon);
    yield* runPreviewCheck(settings);
    yield* runDictionaryCheck(settings);
    yield* runSortAndFacetCheck(settings);
    yield* runPinCheck(settings);
    yield* runRankingChecks(settings, liveTenantSortOwner(session, input.runId, client.storefrontAppId));
  });

/** First of the configuration checks: reports an ambiguous Tenant title default without changing it. */
export const runTenantTitleRecovery = (input: Pick<SettingsProofInput, 'actor' | 'config' | 'runId'>) =>
  Effect.gen(function* tenantTitleRecovery() {
    if (Option.isNone(input.actor) || Option.isNone(input.config.storefrontClient)) {
      yield* note('ranking: no Tenant title default left by an earlier run', 'BLOCKED', 'demo-owner signed in');
      return;
    }
    const session = input.actor.value;
    const { storefrontAppId } = input.config.storefrontClient.value;
    yield* checkTenantTitle(liveConfigurationOwner(session, input.runId, storefrontAppId));
  });
