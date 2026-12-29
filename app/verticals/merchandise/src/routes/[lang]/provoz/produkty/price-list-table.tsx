import { dateLabel, priceListName } from './price-list-format.ts';
import type { ProductLabel } from './product-form-labels.ts';
import { ScrollRegion, SectionCard } from '@app/admin-ui';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { Badge } from '@techsio/ui-kit/atoms/badge';
import type { ColumnDef } from '@techsio/ui-kit/organisms/data-table';
import { Table } from '@techsio/ui-kit/organisms/table';
import { Predicate, Schema } from 'effect';
import { useProductLabel } from './product-form-labels.ts';
import type {
  ComparedList,
  ListPrice,
  PriceComparison,
  PriceList,
  PriceListVariant,
  PriceEntry,
} from './price-list-reads.ts';
import type { CatalogUrl } from './catalog-url.ts';
import { catalogHref, priceListEntryHref } from './catalog-url.ts';
import { CatalogLink, CatalogTable } from './catalog-table.tsx';
import type { ProductsPage } from './products-table.tsx';

// Pricing's decimal wire values can carry nine places and more significant digits than a JS number.
const netLabel = 'priceLists.net';
const decimal = Schema.is(Schema.TemplateLiteral([Schema.Number]));
const formatter = (language: string, currency?: string) => {
  const numbers = new Intl.NumberFormat(
    language,
    currency === undefined ? { maximumFractionDigits: 9 } : { currency, maximumFractionDigits: 9, style: 'currency' },
  );
  return (value: string) => (decimal(value) ? numbers.format(value) : '—');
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
              <Table.ColumnHeader align="end">{k(netLabel)}</Table.ColumnHeader>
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

export const PriceListStatus = ({ list }: { readonly list: PriceList }) => {
  const k = useProductLabel();
  const active = list.status === 'current' && list.products > 0;
  const state = list.status === 'current' && !active ? 'noPrices' : list.status;
  return (
    <Badge severity={active ? 'success' : 'neutral'} size="sm">
      {k(`priceLists.${state}`)}
    </Badge>
  );
};

type PriceListTableProps = {
  readonly count: number;
  readonly empty: string;
  readonly onClear?: (() => void) | undefined;
  readonly page: ProductsPage;
  readonly url: CatalogUrl;
} & (
  | { readonly comparison?: undefined; readonly rows: readonly PriceList[] }
  | {
      readonly comparison: PriceComparison;
      readonly productId: string;
      readonly rows: readonly ComparedList[];
      readonly variant: PriceListVariant;
    }
);

const priceListTableModel = (props: PriceListTableProps, k: ProductLabel, language: string) => {
  const { count, empty, onClear, page, url } = props;
  const classLabel = k('priceLists.classLabel');
  const name = (list: PriceList | ComparedList) => priceListName(list, classLabel);
  const date = dateLabel(language);
  const number = formatter(language);
  const href = (list: PriceList | ComparedList) =>
    catalogHref(`${url.directory('priceLists')}/${encodeURIComponent(list.id)}`, url.query, {
      priceListId: null,
      priceListSearch: null,
      productId: props.comparison === undefined ? null : props.productId,
      productRevision: null,
      products: null,
      tab: null,
      variantId: props.comparison === undefined ? null : props.variant.id,
    });
  const nameColumn = <T extends PriceList | ComparedList>(): ColumnDef<T> => ({
    accessorKey: 'name',
    cell: ({ row }) => (
      <CatalogLink go={url.go} href={href(row.original)}>
        {name(row.original)}
      </CatalogLink>
    ),
    header: k('priceLists.list'),
    meta: { type: 'string' },
  });
  const table = {
    count,
    empty: onClear === undefined ? empty : k('priceLists.noResults'),
    label: name,
    onClear,
    onOpen: (list: PriceList | ComparedList) => url.go(href(list)),
    page,
    url,
  };
  if (props.comparison === undefined) {
    const columns: ColumnDef<PriceList>[] = [
      nameColumn<PriceList>(),
      {
        accessorKey: 'status',
        cell: ({ row }) => <PriceListStatus list={row.original} />,
        header: k('columns.status'),
        meta: { type: 'string', width: 155 },
      },
      {
        accessorKey: 'products',
        cell: ({ row }) => <span className="font-medium tabular-nums">{number(String(row.original.products))}</span>,
        header: k('stats.products'),
        meta: { align: 'end', type: 'number', width: 115 },
      },
      {
        accessorKey: 'variants',
        cell: ({ row }) => <span className="tabular-nums">{number(String(row.original.variants))}</span>,
        header: k('columns.sku'),
        meta: { align: 'end', type: 'number', width: 90 },
      },
      {
        accessorKey: 'activeFrom',
        cell: ({ row: { original: list } }) =>
          list.effectiveTo === null ? date(list.activeFrom) : `${date(list.activeFrom)} – ${date(list.effectiveTo)}`,
        header: k('priceLists.validity'),
        meta: { type: 'string', width: 285 },
      },
    ];
    return { table: { ...table, columns, rows: props.rows } };
  }
  const { comparison, variant } = props;
  const money = formatter(language, comparison.scope.currencyCode);
  const columns: ColumnDef<ComparedList>[] = [
    nameColumn<ComparedList>(),
    {
      cell: ({ row }) => {
        const { price } = row.original;
        return <span className="font-medium tabular-nums">{price.state === 'found' ? money(price.amount) : '—'}</span>;
      },
      header: k(netLabel),
      id: 'net',
      meta: { align: 'end', type: 'number', width: 155 },
    },
    {
      cell: ({ row }) => {
        const { price } = row.original;
        if (price.state === 'found') {
          return date(price.effectiveFrom);
        }
        return k(price.state === 'absent' ? 'priceLists.skuAbsent' : `priceLists.${price.state}`);
      },
      header: k('priceLists.priceStatus'),
      id: 'validity',
      meta: { type: 'string', width: 300 },
    },
  ];
  return { comparison, money, number, table: { ...table, columns, rows: props.rows }, variant };
};

export const PriceListTable = (props: PriceListTableProps) => {
  const k = useProductLabel();
  const { language } = useModernI18n();
  const model = priceListTableModel(props, k, language);
  if (model.comparison === undefined) {
    return <CatalogTable<PriceList> {...model.table} />;
  }
  const { comparison, money, number, variant } = model;
  return (
    <>
      <div className="flex flex-wrap items-center gap-150 text-sm">
        <strong>{variant.sku}</strong>
        <span>
          {k('priceLists.basis', {
            channel: comparison.scope.channelId,
            currency: comparison.scope.currencyCode,
            market: comparison.scope.marketId,
            quantity: number(comparison.scope.unitQuantity),
            unit: variant.unit,
          })}
        </span>
        <span className="font-medium tabular-nums">
          {k('priceLists.base')}:{' '}
          {comparison.base.state === 'found' ? money(comparison.base.amount) : k(`priceLists.${comparison.base.state}`)}
        </span>
      </div>
      <CatalogTable<ComparedList> {...model.table} />
      <PublicTiers base={comparison.base} money={money} number={number} unit={variant.unit} />
    </>
  );
};

const entryColumns = (k: ProductLabel, language: string, currency: string, url: CatalogUrl, listId: string) => {
  const money = formatter(language, currency);
  const date = dateLabel(language);
  const label = (row: PriceEntry) => row.name ?? row.sku ?? k('priceLists.productMissing');
  const columns: ColumnDef<PriceEntry>[] = [
    {
      accessorKey: 'sku',
      cell: ({ row }) => row.original.sku ?? '—',
      header: k('columns.sku'),
      meta: { type: 'string', width: 180 },
    },
    {
      accessorKey: 'name',
      cell: ({ row: { original: entry } }) =>
        entry.target === undefined ? (
          label(entry)
        ) : (
          <CatalogLink go={url.go} href={priceListEntryHref(url, listId, entry.target)}>
            {label(entry)}
          </CatalogLink>
        ),
      header: k('columns.name'),
      meta: { type: 'string' },
    },
    {
      accessorKey: 'amount',
      cell: ({ row }) => <strong className="tabular-nums">{money(row.original.amount)}</strong>,
      header: k(netLabel),
      meta: { align: 'end', type: 'number', width: 175 },
    },
    {
      accessorKey: 'effectiveFrom',
      cell: ({ row }) => date(row.original.effectiveFrom),
      header: k('priceLists.activeFrom'),
      meta: { type: 'string', width: 190 },
    },
  ];
  return { columns, label };
};

export const PriceEntries = ({
  count,
  currency,
  listId,
  page,
  rows,
  url,
}: {
  readonly count: number;
  readonly currency: string;
  readonly listId: string;
  readonly page: ProductsPage;
  readonly rows: readonly PriceEntry[];
  readonly url: CatalogUrl;
}) => {
  const k = useProductLabel();
  const { language } = useModernI18n();
  const { columns, label } = entryColumns(k, language, currency, url, listId);
  return (
    <CatalogTable
      columns={columns}
      count={count}
      detail
      empty={k('priceLists.noEntries')}
      label={label}
      page={page}
      rows={rows}
      url={url}
    />
  );
};
