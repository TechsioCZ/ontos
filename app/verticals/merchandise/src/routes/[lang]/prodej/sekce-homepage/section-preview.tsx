// What one stored section shows on a domain to a guest or to a customer with a price list and a discount, and why saved
// items are left out. The account itself is never asked for: staff may not read what a named customer pays.
import { formatMoney, SectionCard } from '@app/admin-ui';
import { MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';
import type { MarketSettings } from '@app/merchandise-storefront-contracts/market-offers';
import { HomepageSectionDomainSchema } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { HomepageSection } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  HomepageSectionOmission,
  HomepageSectionPreview,
  HomepageSectionPreviewCard,
  HomepageSectionsPreviewRequest,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import {
  ChoiceField,
  FormBuilder,
  FormReact,
  FormRoot,
  RadioField,
  TextField,
  useAtomValue,
} from '@app/core-runtime/ui/form';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import { Button } from '@techsio/ui-kit/atoms/button';
import { StatusText } from '@techsio/ui-kit/atoms/status-text';
import { Effect, Option, Schema } from 'effect';
import { useMemo } from 'react';
import { browserAtomRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { priceListName } from '../../provoz/produkty/price-list-format.ts';
import { readPriceGroups } from '../../provoz/produkty/price-list-reads.ts';
import type { PriceGroups } from '../../provoz/produkty/price-list-reads.ts';
import { useDebounced } from '../../provoz/produkty/product-reads.ts';
import { discountBpsOf, readOwnPrices } from './section-own-prices.ts';
import type { CustomerPriceTerms, OwnPrice } from './section-own-prices.ts';
import { domainChoices, useSectionText, variantDetail, variantTitle } from './section-text.ts';
import type { SectionText } from './section-text.ts';
import { readMarkets, readPreview, useRead } from './sections-api.ts';

const loadingKey = 'preview.loading';

const previewForm = FormReact.make(
  FormBuilder.empty
    .addField('customer', Schema.String)
    .addField('discount', Schema.String)
    .addField('domain', Schema.String)
    .addField('marketId', Schema.String)
    .addField('priceListId', Schema.String),
  {
    fields: {
      customer: RadioField,
      discount: TextField,
      domain: ChoiceField,
      marketId: ChoiceField,
      priceListId: ChoiceField,
    },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);
type PreviewContext = typeof previewForm.schema.Encoded;

const omissionText = (k: SectionText, omission: HomepageSectionOmission): string =>
  omission.reason === 'insufficient-stock'
    ? k('preview.reasons.insufficient-stock', { quantity: omission.neededQuantity, unit: omission.unit })
    : k(`preview.reasons.${omission.reason}`);

/** The choice of a customer without a price list of their own. */
const BASE_PRICES = 'base';

/** Everybody's price with VAT, or the customer's own one without VAT first; never the former in place of the latter. */
const CardPrice = ({
  card,
  own,
}: {
  readonly card: HomepageSectionPreviewCard;
  readonly own: OwnPrice | undefined;
}) => {
  const k = useSectionText();
  const { price } = card;
  if (price === undefined || own === 'withheld') {
    return k('preview.noPrice');
  }
  const { currency, unit } = price;
  return own === undefined ? (
    `${formatMoney(price.grossMinor, currency)} / ${unit}`
  ) : (
    <>
      <span className="block font-medium">
        {k('preview.netPrice', { price: formatMoney(own.netMinor, currency), unit })}
      </span>
      <span className="block text-fg-secondary">
        {k('preview.grossPrice', { price: formatMoney(own.grossMinor, currency) })}
      </span>
    </>
  );
};

const PreviewCards = ({
  ownPrices,
  section,
}: {
  readonly ownPrices: ReadonlyMap<string, OwnPrice>;
  readonly section: HomepageSectionPreview;
}) => {
  const k = useSectionText();
  return (
    <>
      <div className="flex flex-wrap items-center gap-100">
        <Badge severity={section.visibility === 'shown' ? 'success' : 'warning'} size="sm">
          {k(`preview.visibility.${section.visibility}`)}
        </Badge>
        {section.salesData !== undefined && section.salesData !== 'available' && (
          <StatusText showIcon size="sm" status="warning">
            {k(`preview.salesData.${section.salesData}`)}
          </StatusText>
        )}
      </div>
      {section.cards.length === 0 ? (
        <p className="text-fg-secondary text-sm">{k('preview.noCards')}</p>
      ) : (
        <ol className="flex flex-col gap-100 text-sm" data-testid="homepage-preview-cards">
          {section.cards.map((card, index) => (
            <li className="flex items-baseline gap-100" key={card.variant.variantId}>
              <span className="w-6 shrink-0 text-fg-secondary tabular-nums">{index + 1}.</span>
              <span className="min-w-0 flex-1 break-words">
                <span className="block font-medium">{variantTitle(card)}</span>
                <span className="block text-fg-secondary">{variantDetail(card)}</span>
              </span>
              <span className="whitespace-nowrap text-right tabular-nums">
                <CardPrice card={card} own={ownPrices.get(card.variant.variantId)} />
              </span>
            </li>
          ))}
        </ol>
      )}
      {section.omittedItems.length > 0 && (
        <>
          <h3 className="font-semibold text-sm">{k('preview.omitted')}</h3>
          <ul className="flex flex-col gap-100 text-sm" data-testid="homepage-preview-omitted">
            {section.omittedItems.map(({ omission, position, summary, variant }) => (
              <li className="flex items-baseline gap-100" key={variant.variantId}>
                <span className="w-6 shrink-0 text-fg-secondary tabular-nums">{position}.</span>
                <span className="min-w-0 flex-1 break-words">
                  <span className="block font-medium">
                    {summary === undefined ? k('items.unknown') : variantTitle(summary)}
                  </span>
                  <span className="block text-fg-secondary">
                    {summary === undefined ? variant.variantId : variantDetail(summary)}
                  </span>
                </span>
                <StatusText showIcon size="sm" status="warning">
                  {omissionText(k, omission)}
                </StatusText>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
};

/** The stored section in one context, with the prices of a customer on these terms; a guest has none. */
const readPricedPreview = Effect.fn('HomepageSections.pricedPreview')(function* read(
  request: HomepageSectionsPreviewRequest,
  terms: CustomerPriceTerms | undefined,
) {
  const { sections } = yield* readPreview(request);
  const section = sections.find(({ id }) => id === request.sectionId);
  const ownPrices: ReadonlyMap<string, OwnPrice> =
    terms === undefined || section === undefined ? new Map() : yield* readOwnPrices(section.cards, terms);
  return { ownPrices, section };
});

const PreviewResult = ({
  request,
  terms,
}: {
  readonly request: HomepageSectionsPreviewRequest;
  readonly terms: CustomerPriceTerms | undefined;
}) => {
  const k = useSectionText();
  const { answer, reading, reload } = useRead(useMemo(() => readPricedPreview(request, terms), [request, terms]));
  if (answer === undefined) {
    return (
      <p aria-live="polite" className="text-fg-secondary text-sm">
        {k(loadingKey)}
      </p>
    );
  }
  return (
    <>
      {answer.status === 'error' || answer.value.section === undefined ? (
        <StatusText showIcon status="error">
          {k('preview.failed')}
        </StatusText>
      ) : (
        <PreviewCards ownPrices={answer.value.ownPrices} section={answer.value.section} />
      )}
      <div>
        <Button
          appearance="outline"
          isLoading={reading}
          loadingText={k(loadingKey)}
          onClick={reload}
          severity="secondary"
          size="sm"
          type="button"
        >
          {k('preview.refresh')}
        </Button>
      </div>
    </>
  );
};

/** The cards are a guest's for everybody, so the context names no customer. */
const requestOf = (
  { domain, marketId }: Pick<PreviewContext, 'domain' | 'marketId'>,
  sectionId: HomepageSection['id'],
): Option.Option<HomepageSectionsPreviewRequest> =>
  Option.all({
    customer: Option.some({ kind: 'guest' } as const),
    domain: Schema.decodeOption(HomepageSectionDomainSchema)(domain),
    marketId: Schema.decodeOption(MarketIdSchema)(marketId),
  }).pipe(Option.map((context) => ({ context, sectionId })));

/** None for a company without ERP price lists, whose customers all pay the base prices. */
const priceGroups = readPriceGroups().pipe(
  Effect.asSome,
  Effect.catchIf(
    (failure) => failure === 'notConfigured',
    () => Effect.succeedNone,
  ),
);

/** The customer's price list and discount, and the preview on those terms. */
const CustomerPreview = ({
  directory,
  discount: typed,
  priceListId,
  request,
}: {
  readonly directory: PriceGroups;
  readonly discount: string;
  readonly priceListId: string;
  readonly request: HomepageSectionsPreviewRequest;
}) => {
  const k = useSectionText();
  const discountBps = discountBpsOf(useDebounced(typed));
  const terms = useMemo(
    () =>
      discountBps === undefined
        ? undefined
        : { directory, discountBps, priceListId: priceListId === BASE_PRICES ? undefined : priceListId },
    [directory, discountBps, priceListId],
  );
  return (
    <>
      <div className="grid grid-cols-1 gap-200 sm:grid-cols-2">
        <previewForm.priceListId
          items={[
            { label: k('preview.basePrices'), value: BASE_PRICES },
            ...directory.groups.flatMap((list) =>
              list.retired ? [] : [{ label: priceListName(list, k('preview.priceClass')), value: list.id }],
            ),
          ]}
          label={k('preview.priceList')}
        />
        <previewForm.discount
          helpText={k('preview.termsHint')}
          id="homepage-preview-discount"
          label={k('preview.discount')}
          maxLength={5}
        />
      </div>
      {terms === undefined ? (
        <p className="text-fg-secondary text-sm">{k('preview.discountInvalid')}</p>
      ) : (
        <PreviewResult request={request} terms={terms} />
      )}
    </>
  );
};

const CustomerTerms = (props: Omit<Parameters<typeof CustomerPreview>[0], 'directory'>) => {
  const k = useSectionText();
  const { answer, reload } = useRead(priceGroups);
  if (answer === undefined) {
    return <p className="text-fg-secondary text-sm">{k(loadingKey)}</p>;
  }
  if (answer.status === 'ready') {
    return Option.isSome(answer.value) ? (
      <CustomerPreview {...props} directory={answer.value.value} />
    ) : (
      <>
        <p className="text-fg-secondary text-sm">{k('preview.noPriceLists')}</p>
        <PreviewResult request={props.request} terms={undefined} />
      </>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-100">
      <StatusText showIcon status="error">
        {k('preview.priceListsFailed')}
      </StatusText>
      <Button appearance="outline" onClick={reload} severity="secondary" size="sm" type="button">
        {k('retry')}
      </Button>
    </div>
  );
};

const PreviewFields = ({
  initial,
  markets,
  section,
}: {
  readonly initial: PreviewContext;
  readonly markets: readonly MarketSettings[];
  readonly section: HomepageSection;
}) => {
  const k = useSectionText();
  const values = Option.getOrElse(useAtomValue(previewForm.values), () => initial);
  const { customer, discount, domain, marketId, priceListId } = values;
  const { id, revision } = section;
  // A new revision of the section is a new preview.
  const request = useMemo(
    () => ({ revision, value: requestOf({ domain, marketId }, id) }),
    [domain, id, marketId, revision],
  );
  return (
    <>
      <div className="grid grid-cols-1 gap-200 sm:grid-cols-2">
        <previewForm.domain items={domainChoices(k, section.settings.domains)} label={k('preview.domain')} />
        <previewForm.marketId
          items={markets.map(({ currency, marketCode, marketId: value }) => ({
            label: `${marketCode} (${currency})`,
            value,
          }))}
          label={k('preview.market')}
        />
      </div>
      <previewForm.customer
        items={(['guest', 'account'] as const).map((value) => ({ label: k(`preview.customers.${value}`), value }))}
        label={k('preview.customer')}
      />
      {Option.isNone(request.value) && <p className="text-fg-secondary text-sm">{k('preview.incomplete')}</p>}
      {Option.isSome(request.value) &&
        (customer === 'guest' ? (
          <PreviewResult request={request.value.value} terms={undefined} />
        ) : (
          <CustomerTerms discount={discount} priceListId={priceListId} request={request.value.value} />
        ))}
    </>
  );
};

/** The preview of the stored section; unsaved changes of the editor are not part of it. */
export const SectionPreview = ({ section }: { readonly section: HomepageSection }) => {
  const k = useSectionText();
  const { t } = useModernI18n();
  const { answer, reload } = useRead(readMarkets);
  const markets = answer?.status === 'ready' ? answer.value : [];
  const initial: PreviewContext = {
    customer: 'guest',
    discount: '0',
    domain: section.settings.domains[0] ?? '',
    marketId: markets[0]?.marketId ?? '',
    priceListId: BASE_PRICES,
  };
  return (
    <SectionCard title={k('preview.title')}>
      <p className="text-fg-secondary text-sm">{k('preview.hint')}</p>
      {answer === undefined && <p className="text-fg-secondary text-sm">{k(loadingKey)}</p>}
      {answer?.status === 'error' && (
        <div className="flex flex-wrap items-center gap-100">
          <StatusText showIcon status="error">
            {k('preview.failed')}
          </StatusText>
          <Button appearance="outline" onClick={reload} severity="secondary" size="sm" type="button">
            {k('retry')}
          </Button>
        </div>
      )}
      {answer?.status === 'ready' && markets.length === 0 && (
        <StatusText showIcon status="warning">
          {k('preview.noMarkets')}
        </StatusText>
      )}
      {markets.length > 0 && (
        <FormRoot className="flex flex-col gap-200" defaultValues={initial} form={previewForm} translateMessage={t}>
          <PreviewFields initial={initial} markets={markets} section={section} />
        </FormRoot>
      )}
    </SectionCard>
  );
};
