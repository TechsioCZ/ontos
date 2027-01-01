import type { OrderEmailEvent } from '@app/shared-contracts/order-email-policy';
import { OrderEmailSettings } from '../../../../market-admin/order-email-settings.tsx';
import { FederatedI18nBoundary } from '@modern-js/plugin-i18n/runtime';
import { useNavigate } from '@modern-js/plugin-tanstack/runtime';
import { EmptyState, PageHeader, SectionCard, Toaster, useRecordDraft } from '@app/admin-ui';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import {
  akrosOnlinePaymentOf,
  akrosParcelSettingsOf,
  mainSourceProductsOnlyFor,
  orderEmailsFor,
  WarehouseDisplaySchema,
  warehouseDisplayFor,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import type {
  StorefrontCatalogSettings,
  WarehouseDisplay,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { modulePagePreload } from '@app/shared-contracts/page-data';
import type { ModulePageProps } from '@app/shared-contracts/page-data';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { Link } from '@techsio/ui-kit/atoms/link';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { useToast } from '@techsio/ui-kit/molecules/toast';
import {
  CheckboxSettingField,
  FormBuilder,
  FormReact,
  FormRoot,
  RadioField,
  useAtomSet,
  useAtomSubscribe,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { Effect, Equal, Option, Schema } from 'effect';
import { Atom } from 'effect/reactivity';
import { Fragment, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { commerceMarketCatalogI18nResources } from '../../../../i18n/resources.ts';
import { useCompanyData } from '../../../../market-admin/use-company-data.ts';
import { eshopsOverview, showsProductWarehouses } from '../../../../market-admin/eshops-model.ts';
import type { EshopCard, MarketChip } from '../../../../market-admin/eshops-model.ts';
import {
  failureText,
  LoadFailure,
  MarketChipButton,
  NAMESPACE,
  useMarketText,
} from '../../../../market-admin/market-ui.tsx';
import { NewMarketDialog } from '../../../../market-admin/new-market-dialog.tsx';
import {
  creationGrantData,
  marketCatalogData,
  marketSettingsData,
  refreshAll,
  saveStorefrontCatalog,
  storefrontsData,
} from '../../../../market-admin/page-data.ts';
import type { AkrosOnlinePayment } from '@app/merchandise-storefront-contracts/akros-shipping';
import {
  OnlinePaymentByShipping,
  parcelDraft,
  ParcelTariffs,
  parcelValue,
  validParcels,
} from '../../../../market-admin/parcel-tariffs.tsx';
import type { ParcelDraft } from '../../../../market-admin/parcel-tariffs.tsx';
import type { WriteFailure } from '../../../../market-admin/page-data.ts';
import { SearchRulesSection } from '../../../../market-admin/search-rules.tsx';
import { browserAtomRuntime, browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { UltramodernRouteHead } from '../../../ultramodern-route-head';

const AKROS_STOREFRONT = 'akros-storefront';

/** The page's signed-in company, absent outside the Shell. */
interface PageContextProps {
  readonly context: ModulePageProps['context'];
}

/** What the person is told once a market exists, by what happened to its price list. */
const createdMessage = {
  awaitingApproval: 'create.createdPricingAwaitingApproval',
  notSaved: 'create.createdWithoutPricing',
  saved: 'create.created',
} as const;
const legalEntityOf = (context: ModulePageProps['context']) => context?.legalEntityId ?? '';

/** The Shell prepares the market catalog, the e-shop list and the price lists before it reveals the page. */
export const preloadPage = modulePagePreload(
  (props) => marketCatalogData.preload(legalEntityOf(props.context)),
  (props) => storefrontsData.preload(legalEntityOf(props.context)),
  (props) => marketSettingsData.preload(legalEntityOf(props.context)),
  (props) => creationGrantData.preload(legalEntityOf(props.context)),
);

/**
 * The listing preference of one e-shop; every e-shop card has its own. Ticking changes only this form: the card's
 * Save sends it, so the form itself is never submitted.
 */
const listingFormOf = Atom.family((_appId: string) => {
  const form = FormReact.make(
    FormBuilder.empty.addField('mainSourceProductsOnly', Schema.Boolean).addField('warehouseDisplay', Schema.String),
    {
      fields: { mainSourceProductsOnly: CheckboxSettingField, warehouseDisplay: RadioField },
      onSubmit: () => Effect.void,
      runtime: browserAtomRuntime,
    },
  );
  return {
    display: form.getFieldAtoms(form.fields.warehouseDisplay),
    form,
    preference: form.getFieldAtoms(form.fields.mainSourceProductsOnly),
  };
});

/**
 * Keeps the checkbox and the card's draft one value: a tick changes the draft, and a draft that moves without a tick
 * (a refresh, the latest version) moves the checkbox. Rendered inside the form, after it started.
 */
const ListingDraft = ({
  appId,
  draft,
  onDisplay,
  onTick,
  warehouseDisplay,
}: {
  readonly appId: string;
  readonly draft: boolean;
  readonly onDisplay: (value: WarehouseDisplay) => void;
  readonly onTick: (value: boolean) => void;
  readonly warehouseDisplay: WarehouseDisplay;
}) => {
  const { display, preference } = listingFormOf(appId);
  const setDisplay = useAtomSet(display.setValue);
  useAtomSubscribe(
    display.value,
    (next) => {
      if (Option.isSome(next) && Schema.is(WarehouseDisplaySchema)(next.value)) {
        onDisplay(next.value);
      }
    },
    { immediate: false },
  );
  useEffect(() => {
    setDisplay(warehouseDisplay);
  }, [setDisplay, warehouseDisplay]);
  const ticked = useAtomValue(preference.value);
  const setTicked = useAtomSet(preference.setValue);
  useAtomSubscribe(
    preference.value,
    (next) => {
      if (Option.isSome(next)) {
        onTick(next.value);
      }
    },
    { immediate: false },
  );
  const shownDraft = useRef(draft);
  useEffect(() => {
    if (shownDraft.current === draft) {
      return;
    }
    shownDraft.current = draft;
    if (Option.exists(ticked, (value) => value !== draft)) {
      setTicked(draft);
    }
  }, [draft, setTicked, ticked]);
  return null;
};

/** Whether the e-shop lists only main source products; it needs the merchandise settings read, which may be refused. */
export const StorefrontListingSetting = ({
  appId,
  refresh,
  settings,
}: {
  readonly appId: string;
  readonly refresh: Effect.Effect<void>;
  readonly settings: {
    readonly canManageCatalog?: boolean;
    readonly revision: number;
    readonly storefrontCatalogSettings?: StorefrontCatalogSettings;
  };
}) => {
  const { text } = useMarketText();
  const toaster = useToast();
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const showsWarehouses = showsProductWarehouses(appId);
  const catalog = settings.storefrontCatalogSettings ?? {};
  const record = useRecordDraft<
    {
      mainSourceProductsOnly: boolean;
      online: AkrosOnlinePayment | null;
      orderEmails: readonly OrderEmailEvent[];
      parcels: ParcelDraft | null;
      warehouseDisplay: WarehouseDisplay;
    },
    never
  >({
    isValid: ({ parcels }) => settings.canManageCatalog === true && (parcels === null || validParcels(parcels)),
    refresh,
    revision: settings.revision,
    runtime: browserRuntime,
    save: (value, revision, confirmed) => {
      setFailure(null);
      return saveStorefrontCatalog(
        appId,
        value.mainSourceProductsOnly,
        revision,
        showsWarehouses ? value.warehouseDisplay : undefined,
        value.parcels !== null && !Equal.equals(value.parcels, confirmed.parcels)
          ? parcelValue(value.parcels)
          : undefined,
        value.online !== null && !Equal.equals(value.online, confirmed.online) ? value.online : undefined,
        Equal.equals(value.orderEmails, confirmed.orderEmails) ? undefined : value.orderEmails,
      ).pipe(
        Effect.map((outcome) => {
          if (!outcome.ok) {
            setFailure(outcome.reason);
            return outcome.reason === 'conflict' ? ('conflict' as const) : ('failed' as const);
          }
          if (Schema.is(ActionProposalAcceptedSchema)(outcome.value)) {
            toaster.create({ title: text('eshops.listing.proposed'), type: 'warning' });
            return 'proposed' as const;
          }
          toaster.create({ title: text('eshops.listing.saved'), type: 'success' });
          refreshAll(refresh);
          return outcome.value.revision;
        }),
      );
    },
    server: {
      mainSourceProductsOnly: mainSourceProductsOnlyFor(catalog, appId),
      online: appId === AKROS_STOREFRONT ? akrosOnlinePaymentOf(catalog) : null,
      orderEmails: orderEmailsFor(catalog, appId),
      parcels: appId === AKROS_STOREFRONT ? parcelDraft(akrosParcelSettingsOf(catalog)) : null,
      warehouseDisplay: warehouseDisplayFor(catalog, appId),
    },
  });
  const saving = record.status === 'saving';
  const { form: listingForm } = listingFormOf(appId);
  const handleTick = (mainSourceProductsOnly: boolean) =>
    record.setDraft((draft) => ({ ...draft, mainSourceProductsOnly }));
  const handleSave = record.save;
  const handleReload = () => {
    setFailure(null);
    record.reloadLatest();
  };
  return (
    <div className="flex flex-col items-start gap-150 border-border-primary border-t pt-200">
      <FormRoot defaultValues={record.draft} form={listingForm} translateMessage={(message) => text(message)}>
        <ListingDraft
          appId={appId}
          draft={record.draft.mainSourceProductsOnly}
          onDisplay={(warehouseDisplay) => record.setDraft((draft) => ({ ...draft, warehouseDisplay }))}
          onTick={handleTick}
          warehouseDisplay={record.draft.warehouseDisplay}
        />
        <listingForm.mainSourceProductsOnly
          disabled={saving}
          helpText={text('eshops.listing.help')}
          label={text('eshops.listing.label')}
          name={`main-source-products-${appId}`}
          readOnly={settings.canManageCatalog !== true}
        />
        {showsWarehouses && settings.canManageCatalog === true && (
          <listingForm.warehouseDisplay
            disabled={saving}
            items={WarehouseDisplaySchema.literals.map((value) => ({
              label: text(`eshops.warehouses.${value}`),
              value,
            }))}
            label={text('eshops.warehouses.label')}
          />
        )}
        {showsWarehouses && settings.canManageCatalog !== true && (
          <p>
            {text('eshops.warehouses.label')}: {text(`eshops.warehouses.${record.draft.warehouseDisplay}`)}
          </p>
        )}
      </FormRoot>
      <OrderEmailSettings
        appId={appId}
        disabled={saving || settings.canManageCatalog !== true}
        onChange={(orderEmails) => record.setDraft((draft) => ({ ...draft, orderEmails }))}
        value={record.draft.orderEmails}
      />
      {record.draft.online !== null && (
        <OnlinePaymentByShipping
          disabled={saving || settings.canManageCatalog !== true}
          onChange={(online) => record.setDraft((draft) => ({ ...draft, online }))}
          value={record.draft.online}
        />
      )}
      {record.draft.parcels !== null && (
        <ParcelTariffs
          draft={record.draft.parcels}
          onChange={(parcels) => record.setDraft((draft) => ({ ...draft, parcels }))}
          readOnly={settings.canManageCatalog !== true}
          saving={saving}
        />
      )}
      {settings.canManageCatalog === true && (
        <Button disabled={!record.canSave} onClick={handleSave} severity="primary" size="sm">
          {text(saving ? 'eshops.listing.saving' : 'eshops.listing.save')}
        </Button>
      )}
      {failure !== null && <StatusText status="error">{failureText(text, failure)}</StatusText>}
      {record.status === 'conflict' && (
        <Button appearance="outline" onClick={handleReload} severity="secondary" size="sm">
          {text('eshops.listing.reload')}
        </Button>
      )}
    </div>
  );
};

const EshopCardView = ({
  card,
  children,
  onOpenMarket,
}: {
  readonly card: EshopCard;
  readonly children?: ReactNode;
  readonly onOpenMarket: (chip: MarketChip) => void;
}) => {
  const { text } = useMarketText();
  return (
    <SectionCard
      actions={
        card.url === undefined ? undefined : (
          <Link external href={card.url}>
            {text('eshops.open')}
          </Link>
        )
      }
      title={
        <span className="flex flex-wrap items-center gap-100">
          {card.name}
          <Badge severity={card.lifecycle === 'ACTIVE' ? 'success' : 'neutral'} size="sm">
            {text(`eshops.storefrontLifecycle.${card.lifecycle}`)}
          </Badge>
        </span>
      }
    >
      <p className="text-fg-secondary text-sm">{text('eshops.channels', { channels: card.channels.join(', ') })}</p>
      {card.markets.length === 0 ? (
        <p className="text-fg-secondary text-sm">{text('eshops.noMarkets')}</p>
      ) : (
        <div className="flex flex-wrap gap-100">
          {card.markets.map((chip) => (
            <MarketChipButton
              chip={chip}
              key={`${chip.marketId}|${chip.channel ?? ''}`}
              onOpen={() => onOpenMarket(chip)}
            />
          ))}
        </div>
      )}
      {children}
    </SectionCard>
  );
};

const EshopsPageContent = ({ context }: PageContextProps) => {
  const { language, text } = useMarketText();
  const navigate = useNavigate();
  const toaster = useToast();
  const legalEntityId = legalEntityOf(context);
  const catalog = useCompanyData(marketCatalogData, legalEntityId);
  const storefronts = useCompanyData(storefrontsData, legalEntityId);
  const settings = useCompanyData(marketSettingsData, legalEntityId);
  const grant = useCompanyData(creationGrantData, legalEntityId);
  const [creating, setCreating] = useState(false);
  const openMarket = (marketId: string) => {
    void navigate({ to: `/${language}/prodej/eshopy/trhy/${encodeURIComponent(marketId)}` });
  };
  const reload = () =>
    refreshAll(
      marketCatalogData.refresh(legalEntityId),
      storefrontsData.refresh(legalEntityId),
      marketSettingsData.refresh(legalEntityId),
    );
  const canCreate = grant.state === 'ready' && grant.value.canCreateMarket && context !== undefined;
  const settingsValue = settings.state === 'ready' ? settings.value : undefined;
  const header = (
    <PageHeader
      actions={
        canCreate ? (
          <Button onClick={() => setCreating(true)} severity="primary">
            {text('eshops.newMarket')}
          </Button>
        ) : undefined
      }
      description={text('pages.eshops.description')}
      title={text('pages.eshops.title')}
    />
  );
  if (catalog.state !== 'ready') {
    return (
      <div className="flex flex-col gap-300">
        {header}
        {catalog.state === 'pending' ? (
          <StatusText>{text('eshops.loading')}</StatusText>
        ) : (
          <LoadFailure message={text('eshops.loadFailed')} onRetry={reload} />
        )}
      </div>
    );
  }
  const overview = eshopsOverview({
    associations: catalog.value.associations,
    legalEntityId,
    markets: catalog.value.markets,
    settings: settingsValue?.markets ?? [],
    storefronts: storefronts.state === 'ready' ? storefronts.value.applications : [],
    unnamed: (position) => text('eshops.unnamed', { position }),
  });
  return (
    <div className="flex flex-col gap-300">
      {header}
      {storefronts.state === 'failed' && (
        <StatusText status="warning">{text('eshops.storefrontsUnavailable')}</StatusText>
      )}
      {storefronts.state === 'ready' && overview.eshops.length === 0 && <EmptyState title={text('eshops.noEshops')} />}
      {overview.eshops.map((card) => (
        <Fragment key={`${legalEntityId}:${card.appId}`}>
          <EshopCardView card={card} onOpenMarket={(chip) => openMarket(chip.marketId)}>
            {settingsValue !== undefined && (
              <StorefrontListingSetting
                appId={card.appId}
                refresh={marketSettingsData.refresh(legalEntityId)}
                settings={settingsValue}
              />
            )}
          </EshopCardView>
          {settingsValue !== undefined && card.appId === AKROS_STOREFRONT && (
            <SearchRulesSection refresh={marketSettingsData.refresh(legalEntityId)} settings={settingsValue} />
          )}
        </Fragment>
      ))}
      <SectionCard title={text('eshops.unassigned.title')}>
        {overview.unassigned.length === 0 ? (
          <p className="text-fg-secondary text-sm">{text('eshops.unassigned.empty')}</p>
        ) : (
          <div className="flex flex-wrap gap-100">
            {overview.unassigned.map((chip) => (
              <MarketChipButton chip={chip} key={chip.marketId} onOpen={() => openMarket(chip.marketId)} />
            ))}
          </div>
        )}
      </SectionCard>
      {canCreate && creating && (
        <NewMarketDialog
          canConfigurePricing={settingsValue?.canManageMarkets === true}
          legalEntityId={legalEntityId}
          merchandiseRevision={settingsValue?.revision ?? 0}
          onClose={() => setCreating(false)}
          onCreated={({ code, marketId, pricing }) => {
            setCreating(false);
            toaster.create({
              title: text(createdMessage[pricing], { code }),
              type: pricing === 'saved' ? 'success' : 'warning',
            });
            reload();
            openMarket(marketId);
          }}
          tenantId={context.tenantId}
        />
      )}
      <Toaster />
    </div>
  );
};

export const EshopsPage = ({ context }: Partial<Pick<ModulePageProps, 'context'>>) => (
  <FederatedI18nBoundary
    defaultNamespace={NAMESPACE}
    fallbackLanguage="en"
    resources={commerceMarketCatalogI18nResources}
    supportedLanguages={['en', 'cs']}
  >
    <UltramodernRouteHead />
    <EshopsPageContent context={context} key={`${context?.tenantId}:${legalEntityOf(context)}`} />
  </FederatedI18nBoundary>
);

export default EshopsPage;
