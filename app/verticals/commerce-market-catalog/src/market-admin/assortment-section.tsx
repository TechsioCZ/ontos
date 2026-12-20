// "Sortiment a ceník" of the market detail: the merchandise price list of the market and its product exceptions
// (DESIGN 3.2). Price list and offer switches form one draft; its one Save sends the changes.
import {
  SaveBar,
  SaveOutcomeSchema,
  SectionCard,
  UnsavedChangesDialog,
  saveLabelsFor,
  useRecordDraft,
  useUnsavedChangesGuard,
} from '@app/admin-ui';
import type { DraftSaveResult, SaveOutcome } from '@app/admin-ui';
import {
  CheckboxField,
  FormReact,
  FormRoot,
  useAtomSet,
  useAtomSubscribe,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import type { MarketSettings } from '@app/merchandise-storefront-contracts/market-offers';
import type { executeRecords } from '@app/merchandise/apis/records/client';
import { useBlocker } from '@modern-js/plugin-tanstack/runtime';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Fiber, Option, Predicate, Schema } from 'effect';
import type { HttpClient } from 'effect/http';
import { useEffect, useRef, useState } from 'react';
import { CurrencyPicker, useCurrencies } from './currency-picker.tsx';
import { browserAtomRuntime, browserRuntime } from '../runtime/browser-effect-runtime.ts';
import { commandOutcome, offerCommand, sameSectionDraft, saveSectionEffect } from './assortment-save.ts';
import type { SectionDraft, SectionSteps } from './assortment-save.ts';
import { ExceptionsBlock } from './assortment-exceptions.tsx';
import type { SetOffer } from './assortment-exceptions.tsx';
import type { CurrentMarket } from './eshops-model.ts';
import { LiveChecks, PricingFields, pricingControls, pricingFields } from './market-fields.tsx';
import { MarketPricingFormSchema, configureMarketCommand, pricingFormOf, pricingIssues } from './market-form.ts';
import type { MarketPricingForm } from './market-form.ts';
import { failureText, useMarketText } from './market-ui.tsx';
import { currencyPolicyAuthority, currencyPolicyOwner } from './currency-policy-owner.ts';
import type { CurrencySaveFailure } from './currency-policy-owner.ts';
import { marketExceptionsData, WriteFailureSchema } from './page-data.ts';
import { PriceListSetup } from './price-list-setup.tsx';
import type { ExceptionsInput, MarketInput, WriteFailure, WriteOutcome } from './page-data.ts';

export { priceListSaveResult } from './assortment-save.ts';

/**
 * How the price list's currency changes: `price-list` as a plain price-list field (a market outside the e-shop's
 * currency setup), `consent` with the tenant-wide currency consent, `owner-only` not here (shown read-only).
 */
export const CurrencyAccessSchema = Schema.Literals(['price-list', 'consent', 'owner-only']);
export type CurrencyAccess = typeof CurrencyAccessSchema.Type;
const [PRICE_LIST, CONSENT, OWNER_ONLY] = CurrencyAccessSchema.literals;

type CurrencyReview = Exclude<CurrencySaveFailure, 'changed' | 'forbidden' | 'unavailable'>;
const isWriteFailure = Schema.is(WriteFailureSchema);

interface AssortmentSectionProps {
  readonly currencyEligible: boolean;
  readonly input: MarketInput;
  readonly market: CurrentMarket;
  /** A change was parked for approval: nothing changed yet. */
  readonly onAwaitingApproval: () => void;
  readonly onDone: (message: string) => void;
  readonly records: Effect.Success<ReturnType<typeof executeRecords>> | undefined;
  readonly recordsFailed: boolean;
  /** Re-reads the price lists (records `markets`). */
  readonly refreshSettings: Effect.Effect<void>;
}

/** The product exceptions shown under the price list, with the page the section is on. */
export interface ExceptionsSpec {
  readonly input: ExceptionsInput;
  /** The offer a product has when it is not an exception. */
  readonly offeredByDefault: boolean;
  readonly onOffset: (offset: number) => void;
}

interface PriceListEditorProps {
  readonly canManage: boolean;
  readonly currencyAccess?: CurrencyAccess;
  readonly exceptions?: ExceptionsSpec | undefined;
  readonly market: CurrentMarket;
  readonly onAwaitingApproval: () => void;
  readonly onDone?: ((message: string) => void) | undefined;
  readonly refresh: Effect.Effect<void>;
  /** The catalogue revision of the records the offers are sent over. */
  readonly revision: number;
  readonly settings: MarketSettings;
}

const isSaveOutcome = Schema.is(SaveOutcomeSchema);

/**
 * The price list as the section's form shows it. Typing changes only the section's draft; its Save sends it, so the
 * form itself is never submitted.
 */
const priceListForm = FormReact.make(pricingFields.addField('consent', Schema.Boolean), {
  fields: { ...pricingControls, consent: CheckboxField },
  onSubmit: () => Effect.void,
  runtime: browserAtomRuntime,
});

const decodePricing = Schema.decodeUnknownOption(MarketPricingFormSchema);

type PriceListValues = Omit<typeof priceListForm.schema.Encoded, 'consent'>;
const samePricing = (values: PriceListValues, pricing: MarketPricingForm): boolean =>
  values.currency === pricing.currency &&
  values.exchangeRate === pricing.exchangeRate &&
  values.offerMode === pricing.offerMode &&
  values.roundingMinor === pricing.roundingMinor;

/**
 * Keeps the price-list fields and the section's draft one price list: typing changes the draft, and a draft that moves
 * without typing (Zahodit změny, the latest version, a refresh) moves the fields. Rendered inside the form, after it
 * started.
 */
const PricingDraft = ({
  consent,
  onPricing,
  pricing,
}: {
  readonly consent: boolean;
  readonly onPricing: (pricing: MarketPricingForm, consent: boolean) => void;
  readonly pricing: MarketPricingForm;
}) => {
  const values = useAtomValue(priceListForm.values);
  const setValues = useAtomSet(priceListForm.setValues);
  useAtomSubscribe(
    priceListForm.values,
    (next) => {
      // The choices offer only the currencies and offer modes a price list takes.
      const shown = next.pipe(Option.flatMap(decodePricing));
      if (Option.isSome(shown) && Option.isSome(next)) {
        onPricing(shown.value, next.value.consent);
      }
    },
    { immediate: false },
  );
  const shownDraft = useRef({ consent, pricing });
  useEffect(() => {
    if (shownDraft.current.pricing === pricing && shownDraft.current.consent === consent) {
      return;
    }
    shownDraft.current = { consent, pricing };
    if (Option.exists(values, (shown) => shown.consent !== consent || !samePricing(shown, pricing))) {
      setValues({ ...pricing, consent });
    }
  }, [consent, pricing, setValues, values]);
  return null;
};

const outcomeOf = (result: DraftSaveResult<SectionDraft>): SaveOutcome | number =>
  isSaveOutcome(result) || Predicate.isNumber(result) ? result : result.outcome;

/**
 * The price list and the offers of the section: edits change only the draft on screen, and the one Save sends the
 * changed price list (one ConfigureMarket) and each changed offer once. A change parked for approval is 'proposed'
 * and is not sent again.
 */
export const PriceListEditor = ({
  canManage,
  currencyAccess = PRICE_LIST,
  exceptions,
  market,
  onAwaitingApproval,
  onDone,
  refresh,
  revision,
  settings,
}: PriceListEditorProps) => {
  const { language, text } = useMarketText();
  // The offer of each product as the server has it; a changed product is compared with it on Save.
  const serverOffers = useRef(new Map<string, boolean>());
  const marketId = market.marketRef.resourceId;
  const currencies = useCurrencies(marketId, canManage && currencyAccess !== OWNER_ONLY);
  const setPricing = useAtomSet(priceListForm.setValues);
  // Why the last command of a save was refused; the save bar names it while the save is failed. A currency review is an
  // owner state the currency save named: a reload does not cure it, so the save bar says what to put right.
  const [failure, setFailure] = useState<WriteFailure | CurrencyReview | null>(null);
  const noted = <A,>(outcome: WriteOutcome<A>) =>
    Effect.sync(() => {
      setFailure(outcome.ok ? null : outcome.reason);
    });
  const [incomplete, setIncomplete] = useState(false);
  const saveCurrencies = (
    value: SectionDraft,
    confirmed: SectionDraft,
    expectedRevision: number,
  ): Effect.Effect<DraftSaveResult<SectionDraft>, never, HttpClient.HttpClient> => {
    const input = exceptions?.input;
    if (
      input === undefined ||
      currencyAccess !== CONSENT ||
      input.marketId !== marketId ||
      market.marketRef.tenantId !== input.tenantId ||
      market.sellingLegalEntityRef.tenantId !== input.tenantId ||
      market.sellingLegalEntityRef.resourceId !== input.legalEntityId ||
      market.lifecycle !== 'ACTIVE' ||
      !canManage ||
      Object.keys(value.offers).length > 0
    ) {
      return Effect.succeed('failed');
    }
    const command = configureMarketCommand({
      expectedRevision,
      form: value.pricing,
      marketCode: market.marketCode,
      marketId,
    });
    return currencyPolicyOwner(command).pipe(
      Effect.match({
        onFailure: (reason): DraftSaveResult<SectionDraft> => {
          setIncomplete(reason === 'unavailable');
          if (reason === 'changed') {
            setFailure('conflict');
            return 'conflict';
          }
          setFailure(reason);
          return 'failed';
        },
        onSuccess: (result): DraftSaveResult<SectionDraft> => {
          setFailure(null);
          if (result.status === 'proposed') {
            return 'proposed';
          }
          setIncomplete(result.status !== 'verified');
          if (result.status === 'reload') {
            return 'conflict';
          }
          if (result.status === 'incomplete') {
            return {
              confirmed: { ...confirmed, pricing: value.pricing },
              outcome: 'failed',
              revision: result.revision,
            };
          }
          currencies.type('');
          return result.revision;
        },
      }),
    );
  };
  const stepsOf = (serverOffersNow: Map<string, boolean>): SectionSteps => ({
    configure: (pricing, expectedRevision) =>
      commandOutcome(
        configureMarketCommand({ expectedRevision, form: pricing, marketCode: market.marketCode, marketId }),
        revision,
      ).pipe(Effect.tap(noted)),
    // Each offer names the offer it was read with, so the owner refuses it when someone changed it in the meantime.
    offer: (productId, offered) =>
      commandOutcome(
        offerCommand({ marketId, offered, productId, read: serverOffersNow.get(productId) }),
        revision,
      ).pipe(Effect.tap(noted)),
    serverOffers: serverOffersNow,
  });
  const announce = (result: DraftSaveResult<SectionDraft>) =>
    Effect.sync(() => {
      const outcome = outcomeOf(result);
      if (outcome === 'proposed') {
        onAwaitingApproval();
        return;
      }
      if (outcome === 'saved' || Predicate.isNumber(outcome)) {
        if (exceptions !== undefined) {
          browserRuntime.runFork(marketExceptionsData.refresh(exceptions.input));
        }
        onDone?.(text('detail.assortment.saved', { code: market.marketCode }));
      }
    });
  const eligibleDraft = (value: SectionDraft, confirmed: SectionDraft) =>
    (value.pricing.currency === confirmed.pricing.currency &&
      currencies.candidate === '' &&
      Boolean(value.currencyRequest) === Boolean(confirmed.currencyRequest)) ||
    (currencies.allows(value.pricing.currency) &&
      currencyAccess !== OWNER_ONLY &&
      (currencyAccess === CONSENT
        ? Boolean(value.currencyRequest) !== Boolean(confirmed.currencyRequest)
        : currencies.data?.additions.includes(value.pricing.currency) === false));
  const record = useRecordDraft<SectionDraft, HttpClient.HttpClient>({
    equals: sameSectionDraft,
    isValid: (value, confirmed) =>
      pricingIssues(value.pricing).length === 0 &&
      eligibleDraft(value, confirmed) &&
      (Boolean(value.currencyRequest) === Boolean(confirmed.currencyRequest) || Object.keys(value.offers).length === 0),
    // "Načíst aktuální verzi" re-reads the offers too, so a conflict shows the other person's offer change and the next
    // switch is checked against it.
    refresh:
      exceptions === undefined ? refresh : Effect.andThen(refresh, marketExceptionsData.refresh(exceptions.input)),
    revision: settings.revision,
    runtime: browserRuntime,
    save: (value, expectedRevision, confirmed) => {
      if (!eligibleDraft(value, confirmed)) {
        return Effect.succeed('failed' as const).pipe(Effect.tap(announce));
      }
      const save =
        Boolean(value.currencyRequest) === Boolean(confirmed.currencyRequest)
          ? saveSectionEffect(stepsOf(serverOffers.current), value, confirmed, expectedRevision)
          : saveCurrencies(value, confirmed, expectedRevision);
      return save.pipe(Effect.tap(announce));
    },
    server: { offers: {}, pricing: pricingFormOf(settings) },
  });
  // Leaving the detail page with unsaved changes asks first; the dialog is the one question for this form.
  const blocker = useBlocker({ enableBeforeUnload: false, shouldBlockFn: () => record.dirty, withResolver: true });
  const guard = useUnsavedChangesGuard({
    draft: record,
    navigation: blocker,
    onDiscard: () => {
      currencies.type('');
      record.discard();
    },
  });
  const labels = saveLabelsFor(language);
  // A switch or a search result changes the draft only; the section's Save sends it.
  const setOffer: SetOffer = (productId, name, offered, currentlyOffered) => {
    // The offer the product shows now, as last read; a Save compares the draft with it. A search hit does not know
    // the product's offer, so its Save claims no read offer (a plain set, not checked against a stale one).
    if (currentlyOffered === undefined) {
      serverOffers.current.delete(productId);
    } else {
      serverOffers.current.set(productId, currentlyOffered);
    }
    // Switching an offer back to what the server has takes it out of the draft again.
    record.setDraft((current) => {
      const others = Object.fromEntries(Object.entries(current.offers).filter(([id]) => id !== productId));
      return {
        ...current,
        offers: offered === currentlyOffered ? others : { ...others, [productId]: { name, offered } },
      };
    });
  };
  const handleOffset = (offset: number) => exceptions?.onOffset(offset);
  const base = record.confirmed;
  const requested = Boolean(record.draft.currencyRequest) !== Boolean(base.currencyRequest);
  const exceptionsView =
    exceptions === undefined ? null : (
      <ExceptionsBlock
        canManage={canManage && !requested}
        input={exceptions.input}
        offeredByDefault={exceptions.offeredByDefault}
        offers={record.draft.offers}
        onOffset={handleOffset}
        onSetOffer={setOffer}
      />
    );
  if (!canManage) {
    const mode = text(`form.offerMode${settings.offerMode}`);
    const summary = text('detail.assortment.summary', {
      currency: settings.currency,
      rate: settings.exchangeRate,
      rounding: settings.roundingMinor,
    });
    return (
      <div className="flex flex-col gap-150">
        <p className="text-sm">{[mode, summary].join(' · ')}</p>
        {exceptionsView}
      </div>
    );
  }
  const handleReloadLatest = record.reloadLatest;
  const handleSave = record.save;
  const reviewText = (review: CurrencyReview) =>
    text(`detail.assortment.currencyReview.${review}`, {
      code: market.marketCode,
      currency: record.draft.pricing.currency,
    });
  const failureMessage = (reason: WriteFailure | CurrencyReview) =>
    isWriteFailure(reason) ? failureText(text, reason) : reviewText(reason);
  const saveError = failure === null ? null : failureMessage(failure);
  return (
    <div className="flex flex-col gap-150">
      <FormRoot
        defaultValues={{ ...record.draft.pricing, consent: requested }}
        form={priceListForm}
        translateMessage={(message) => text(message)}
      >
        <PricingDraft
          consent={requested}
          onPricing={(pricing, consent) =>
            record.setDraft((current) =>
              samePricing(pricing, current.pricing) && consent === requested
                ? current
                : { ...current, currencyRequest: consent !== Boolean(base.currencyRequest), pricing },
            )
          }
          pricing={record.draft.pricing}
        />
        {/* An invalid price list names its fields at once. */}
        <LiveChecks checking form={priceListForm} />
        <PricingFields
          form={priceListForm}
          picker={
            <CurrencyPicker
              currencies={currencies}
              disabled={record.status === 'saving' || requested}
              hint={currencyAccess === OWNER_ONLY ? text('detail.assortment.currencyOwnerOnly') : undefined}
              onChange={(currency) => setPricing({ ...record.draft.pricing, consent: false, currency })}
              value={record.draft.pricing.currency}
            />
          }
          prefix="market-pricing"
          size="sm"
        />
        {currencyAccess === CONSENT && (
          <priceListForm.consent
            disabled={
              record.status === 'saving' ||
              record.status === 'proposed' ||
              (!requested &&
                (!currencies.allows(record.draft.pricing.currency) || Object.keys(record.draft.offers).length > 0))
            }
            id="market-pricing-consent"
            label={text('detail.assortment.currencyConsent', {
              code: market.marketCode,
              currency: record.draft.pricing.currency,
            })}
          />
        )}
      </FormRoot>
      {incomplete && <StatusText status="error">{text('detail.assortment.currencyIncomplete')}</StatusText>}
      {exceptionsView}
      <SaveBar
        error={saveError}
        labels={labels}
        onReloadLatest={handleReloadLatest}
        onSave={handleSave}
        status={record.status}
      />
      <UnsavedChangesDialog labels={labels} prompt={guard.prompt} />
    </div>
  );
};
interface PriceListProps {
  readonly canManage: boolean;
  readonly currencyAccess: CurrencyAccess;
  readonly exceptions: ExceptionsSpec | undefined;
  readonly market: CurrentMarket;
  readonly onAwaitingApproval: () => void;
  readonly onDone: (message: string) => void;
  readonly refresh: Effect.Effect<void>;
  readonly revision: number;
  readonly settings: MarketSettings | undefined;
}

const PriceList = ({
  canManage,
  currencyAccess,
  exceptions,
  market,
  onAwaitingApproval,
  onDone,
  refresh,
  revision,
  settings,
}: PriceListProps) => {
  const editable = canManage && market.lifecycle !== 'RETIRED';
  if (settings === undefined) {
    // Creating the price list puts the whole catalogue on the market's e-shops: it asks first.
    return (
      <PriceListSetup
        editable={editable}
        market={market}
        onAwaitingApproval={onAwaitingApproval}
        onDone={onDone}
        revision={revision}
      />
    );
  }
  return (
    <PriceListEditor
      canManage={editable}
      currencyAccess={currencyAccess}
      exceptions={exceptions}
      key={market.marketRef.resourceId}
      market={market}
      onAwaitingApproval={onAwaitingApproval}
      onDone={onDone}
      refresh={refresh}
      revision={revision}
      settings={settings}
    />
  );
};

/**
 * Asks the Shell once per mount whether this session's currency save would pass, so the consent is never offered to
 * someone it refuses. Until it answers yes, or when it cannot answer, the currency is read-only.
 */
const useCurrencyAccess = (eligible: boolean): CurrencyAccess => {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    const fiber = browserRuntime.runFork(
      eligible
        ? currencyPolicyAuthority.pipe(Effect.flatMap((answer) => Effect.sync(() => setAllowed(answer))))
        : Effect.void,
    );
    return () => {
      browserRuntime.runFork(Fiber.interrupt(fiber));
    };
  }, [eligible]);
  if (!eligible) {
    return PRICE_LIST;
  }
  return allowed ? CONSENT : OWNER_ONLY;
};

export const AssortmentSection = ({
  currencyEligible,
  input,
  market,
  onAwaitingApproval,
  onDone,
  records,
  recordsFailed,
  refreshSettings,
}: AssortmentSectionProps) => {
  const { text } = useMarketText();
  const [offset, setOffset] = useState(0);
  const currencyAccess = useCurrencyAccess(currencyEligible);
  if (records === undefined) {
    return (
      <SectionCard title={text('detail.assortment.title')}>
        <StatusText status={recordsFailed ? 'error' : 'default'}>
          {text(recordsFailed ? 'detail.assortment.unavailable' : 'detail.loading')}
        </StatusText>
      </SectionCard>
    );
  }
  const page: ExceptionsInput = { ...input, offset };
  const settings = records.markets?.find((candidate) => candidate.marketId === input.marketId);
  const canManage = records.canManageMarkets === true && market.lifecycle !== 'RETIRED';
  const retired = market.lifecycle === 'RETIRED';
  const offeredByDefault = settings?.offerMode !== 'SELECTED_PRODUCTS';
  const exceptions =
    retired || settings === undefined ? undefined : { input: page, offeredByDefault, onOffset: setOffset };
  return (
    <SectionCard title={text('detail.assortment.title')}>
      <PriceList
        canManage={canManage}
        currencyAccess={currencyAccess}
        exceptions={exceptions}
        market={market}
        onAwaitingApproval={onAwaitingApproval}
        onDone={onDone}
        refresh={refreshSettings}
        revision={records.revision}
        settings={settings}
      />
      {retired && <p className="text-fg-secondary text-sm">{text('detail.assortment.retired')}</p>}
      {!retired && !canManage && settings !== undefined && (
        <p className="text-fg-secondary text-sm">{text('detail.assortment.readOnly')}</p>
      )}
    </SectionCard>
  );
};
