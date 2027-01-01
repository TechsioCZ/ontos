// What one stored section shows on a domain to a guest or to one customer account, and why saved items are left out.
import { formatMoney, SectionCard } from '@app/admin-ui';
import { MarketIdSchema } from '@app/merchandise-storefront-contracts/market-offers';
import type { MarketSettings } from '@app/merchandise-storefront-contracts/market-offers';
import { CustomerAccountIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { HomepageSectionDomainSchema } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { HomepageSection } from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  HomepageSectionOmission,
  HomepageSectionPreview,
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
import { useDebounced } from '../../provoz/produkty/product-reads.ts';
import { channelOf, domainChoices, useSectionText, variantDetail, variantTitle } from './section-text.ts';
import type { SectionText } from './section-text.ts';
import { readMarkets, readPreview, useRead } from './sections-api.ts';

const loadingKey = 'preview.loading';

const previewForm = FormReact.make(
  FormBuilder.empty
    .addField('account', Schema.String)
    .addField('customer', Schema.String)
    .addField('domain', Schema.String)
    .addField('marketId', Schema.String),
  {
    fields: { account: TextField, customer: RadioField, domain: ChoiceField, marketId: ChoiceField },
    onSubmit: () => Effect.void,
    runtime: browserAtomRuntime,
  },
);
type PreviewContext = typeof previewForm.schema.Encoded;

const omissionText = (k: SectionText, omission: HomepageSectionOmission): string =>
  omission.reason === 'insufficient-stock'
    ? k('preview.reasons.insufficient-stock', { quantity: omission.neededQuantity, unit: omission.unit })
    : k(`preview.reasons.${omission.reason}`);

const PreviewCards = ({ section }: { readonly section: HomepageSectionPreview }) => {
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
              <span className="whitespace-nowrap tabular-nums">
                {card.price === undefined
                  ? k('preview.noPrice')
                  : `${formatMoney(card.price.grossMinor, card.price.currency)} / ${card.price.unit}`}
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

const PreviewResult = ({ request }: { readonly request: HomepageSectionsPreviewRequest }) => {
  const k = useSectionText();
  const { answer, reading, reload } = useRead(useMemo(() => readPreview(request), [request]));
  if (answer === undefined) {
    return (
      <p aria-live="polite" className="text-fg-secondary text-sm">
        {k(loadingKey)}
      </p>
    );
  }
  const section =
    answer.status === 'ready' ? answer.value.sections.find(({ id }) => id === request.sectionId) : undefined;
  return (
    <>
      {section === undefined ? (
        <StatusText showIcon status="error">
          {k('preview.failed')}
        </StatusText>
      ) : (
        <PreviewCards section={section} />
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

const requestOf = (
  { account, customer, domain, marketId }: PreviewContext,
  sectionId: HomepageSection['id'],
): Option.Option<HomepageSectionsPreviewRequest> =>
  Option.all({
    customer:
      customer === 'guest'
        ? Option.some({ kind: 'guest' } as const)
        : Schema.decodeOption(CustomerAccountIdSchema)(account.trim()).pipe(
            Option.map((customerAccountId) => ({ customerAccountId, kind: 'account' }) as const),
          ),
    domain: Schema.decodeOption(HomepageSectionDomainSchema)(domain),
    marketId: Schema.decodeOption(MarketIdSchema)(marketId),
  }).pipe(Option.map((context) => ({ channel: channelOf(domain), context, sectionId })));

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
  const account = useDebounced(values.account);
  const { customer, domain, marketId } = values;
  const { id, revision } = section;
  // A new revision of the section is a new preview.
  const request = useMemo(
    () => ({ revision, value: requestOf({ account, customer, domain, marketId }, id) }),
    [account, customer, domain, id, marketId, revision],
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
      {customer === 'account' && (
        <previewForm.account
          helpText={k('preview.accountHint')}
          id="homepage-preview-account"
          label={k('preview.account')}
          maxLength={300}
        />
      )}
      {Option.isSome(request.value) ? (
        <PreviewResult request={request.value.value} />
      ) : (
        <p className="text-fg-secondary text-sm">{k('preview.incomplete')}</p>
      )}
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
    account: '',
    customer: 'guest',
    domain: section.settings.domains[0] ?? '',
    marketId: markets[0]?.marketId ?? '',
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
