import { ScrollRegion, SectionCard } from '@app/admin-ui';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Table } from '@techsio/ui-kit/organisms/table';
import { DateTime, Option, Predicate, Schema } from 'effect';
import { useProductLabel } from './product-form-labels.ts';
import type { ListPrice, PriceComparison, PriceList, PriceListPage, PriceListVariant } from './price-list-reads.ts';

// Pricing's decimal wire values can carry nine places and more significant digits than a JS number.
const decimal = Schema.is(Schema.TemplateLiteral([Schema.Number]));
const formatter = (language: string, currency?: string) => {
  const numbers = new Intl.NumberFormat(
    language,
    currency === undefined ? { maximumFractionDigits: 9 } : { currency, maximumFractionDigits: 9, style: 'currency' },
  );
  return (value: string) => (decimal(value) ? numbers.format(value) : '—');
};

const dateLabel = (language: string) => {
  const dates = new Intl.DateTimeFormat(language, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Europe/Prague',
  });
  return (value: string) =>
    Option.match(DateTime.make(value), {
      onNone: () => '—',
      onSome: (date) => dates.format(DateTime.toEpochMillis(date)),
    });
};

interface PriceRowProps {
  readonly date: (value: string) => string;
  readonly list?: PriceList;
  readonly money: (value: string) => string;
  readonly price: ListPrice | undefined;
}

const PriceRow = ({ date, list, money, price }: PriceRowProps) => {
  const k = useProductLabel();
  return (
    <Table.Row>
      <Table.Cell className="font-medium">
        {list === undefined ? k('priceLists.base') : list.name}
        {list !== undefined && <div className="text-fg-secondary text-xs">{list.businessCode}</div>}
      </Table.Cell>
      <Table.Cell className="whitespace-nowrap tabular-nums">{list?.code ?? '—'}</Table.Cell>
      {price === undefined ? (
        <Table.Cell>{list?.retired === true ? k('priceLists.retired') : date(list?.activeFrom ?? '')}</Table.Cell>
      ) : (
        <>
          <Table.Cell align="end" className="whitespace-nowrap font-medium tabular-nums">
            {price.state === 'found' ? money(price.amount) : '—'}
          </Table.Cell>
          <Table.Cell>
            {price.state === 'found' ? date(price.effectiveFrom) : k(`priceLists.${price.state}`)}
          </Table.Cell>
        </>
      )}
    </Table.Row>
  );
};

const PublicTiers = ({
  base,
  money,
  number,
  unit,
}: {
  readonly base: ListPrice;
  readonly money: (value: string) => string;
  readonly number: (value: string) => string;
  readonly unit: string;
}) => {
  const k = useProductLabel();
  if (base.state !== 'found') {
    return null;
  }
  const title = k('priceLists.tiers');
  if (!Predicate.isTagged(base.tiers, 'QUANTITY_TIERS_CURRENT') || base.tiers.tiers.length === 0) {
    return (
      <p className="text-fg-secondary text-sm">
        {k(
          Predicate.isTagged(base.tiers, 'QUANTITY_TIERS_CURRENT')
            ? 'priceLists.noTiers'
            : 'priceLists.tiersUnavailable',
        )}
      </p>
    );
  }
  return (
    <SectionCard flush title={title}>
      <ScrollRegion label={title}>
        <Table appearance="line" size="sm">
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeader align="end">{k('priceLists.threshold')}</Table.ColumnHeader>
              <Table.ColumnHeader align="end">{k('priceLists.net')}</Table.ColumnHeader>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            {base.tiers.tiers.map(({ thresholdQuantity, unitPrice }) => (
              <Table.Row key={thresholdQuantity}>
                <Table.Cell align="end" className="tabular-nums">
                  {number(thresholdQuantity)} {unit}
                </Table.Cell>
                <Table.Cell align="end" className="tabular-nums">
                  {money(unitPrice.amount)}
                </Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </ScrollRegion>
    </SectionCard>
  );
};

export const PriceListTable = ({
  comparison,
  page,
  variant,
}: {
  readonly comparison?: PriceComparison;
  readonly page: PriceListPage;
  readonly variant?: PriceListVariant;
}) => {
  const k = useProductLabel();
  const { language } = useModernI18n();
  const date = dateLabel(language);
  const number = formatter(language);
  const money = formatter(language, comparison?.scope.currencyCode);
  const title = k('priceLists.count', { count: page.count });
  const scope = comparison?.scope;
  return (
    <>
      <SectionCard flush title={title}>
        {variant !== undefined && scope !== undefined && (
          <p className="px-250 text-sm">
            <strong>{variant.sku}</strong> · {variant.name} ·{' '}
            {k('priceLists.basis', {
              channel: scope.channelId,
              currency: scope.currencyCode,
              market: scope.marketId,
              quantity: number(scope.unitQuantity),
              unit: variant.unit,
            })}
          </p>
        )}
        {page.count === 0 && <p className="px-250 pb-200 text-fg-secondary text-sm">{k('priceLists.empty')}</p>}
        {(page.count > 0 || comparison !== undefined) && (
          <ScrollRegion label={title}>
            <Table appearance="line" size="sm">
              <Table.Header>
                <Table.Row>
                  <Table.ColumnHeader>{k('priceLists.list')}</Table.ColumnHeader>
                  <Table.ColumnHeader>{k('priceLists.code')}</Table.ColumnHeader>
                  {comparison !== undefined && (
                    <Table.ColumnHeader align="end">{k('priceLists.net')}</Table.ColumnHeader>
                  )}
                  <Table.ColumnHeader>
                    {k(comparison === undefined ? 'priceLists.activeFrom' : 'priceLists.validity')}
                  </Table.ColumnHeader>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {comparison !== undefined && <PriceRow date={date} money={money} price={comparison.base} />}
                {page.lists.map((list, index) => (
                  <PriceRow date={date} key={list.code} list={list} money={money} price={comparison?.prices[index]} />
                ))}
              </Table.Body>
            </Table>
          </ScrollRegion>
        )}
      </SectionCard>
      {comparison !== undefined && variant !== undefined && (
        <PublicTiers base={comparison.base} money={money} number={number} unit={variant.unit} />
      )}
    </>
  );
};
