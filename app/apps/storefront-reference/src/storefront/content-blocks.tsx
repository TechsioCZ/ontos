import type {
  RenderAttribution,
  RenderBlock,
  RenderContentSection,
  RenderSource,
  RenderSpans,
} from '@app/storefront-foundation/render/view';
import { Link } from '@techsio/ui-kit/atoms/link';
import { Table } from '@techsio/ui-kit/organisms/table';
import { Match } from 'effect';

import { keyed } from './keyed.ts';
import type { Labels } from './labels.ts';
import { SpansView } from './spans.tsx';

interface LabelProps {
  readonly labels: Labels;
}

const SourceView = ({ source }: { readonly source: RenderSource }) =>
  source.href === undefined ? source.text : <Link href={source.href}>{source.text}</Link>;

/** One stated fact of the text's provenance, with the words that name it; nothing is made up for a missing one. */
const Fact = ({ label, value }: { readonly label: string; readonly value?: string | undefined }) =>
  value === undefined ? null : (
    <>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </>
  );

const AttributionView = ({ attribution, labels }: LabelProps & { readonly attribution: RenderAttribution }) => (
  <dl>
    <Fact label={labels.content.author} value={attribution.author} />
    <Fact label={labels.content.authorExperience} value={attribution.authorExperience} />
    <Fact label={labels.content.reviewer} value={attribution.reviewer} />
    <Fact label={labels.content.method} value={attribution.method} />
    <Fact label={labels.content.testedOn} value={attribution.testedOn} />
    <Fact label={labels.content.factualUpdatedOn} value={attribution.factualUpdatedOn} />
    {attribution.sources.length === 0 ? null : (
      <>
        <dt>{labels.content.sources}</dt>
        {keyed(attribution.sources, ({ text }) => text).map(({ item, key }) => (
          <dd key={key}>
            <SourceView source={item} />
          </dd>
        ))}
      </>
    )}
  </dl>
);

const HEADINGS = { 2: 'h2', 3: 'h3', 4: 'h4' } as const;

const HeadingView = ({ level, text }: { readonly level: 2 | 3 | 4; readonly text: string }) => {
  const Heading = HEADINGS[level];
  return <Heading>{text}</Heading>;
};

/** What the words of a list item are, for the item's key. */
const wordsOf = (spans: RenderSpans): string => spans.map(({ text }) => text).join('');

const ListItems = ({ items }: { readonly items: readonly RenderSpans[] }) => (
  <>
    {keyed(items, wordsOf).map(({ item, key }) => (
      <li key={key}>
        <SpansView spans={item} />
      </li>
    ))}
  </>
);

const Paragraph = ({ spans }: { readonly spans?: RenderSpans | undefined }) =>
  spans === undefined ? null : (
    <p>
      <SpansView spans={spans} />
    </p>
  );

type ComparisonBlock = Extract<RenderBlock, { readonly kind: 'comparisonTable' }>;

/** A header or row label with its unit; what the editor left out stays out. */
const withUnit = (name: string | undefined, unit: string | undefined): string =>
  [name, unit === undefined ? undefined : `(${unit})`].filter((part) => part !== undefined).join(' ');

const ComparisonTable = ({ block, labels }: LabelProps & { readonly block: ComparisonBlock }) => {
  // Demo's Content publishes tables without column headers or row labels, and with its first row as the header.
  const rowLabels = block.rows.some(({ label, unit }) => label !== undefined || unit !== undefined);
  const columnHeaders = block.columns.some(({ header, unit }) => header !== undefined || unit !== undefined);
  const headerRow = block.firstRowIsHeader === true ? block.rows[0] : undefined;
  const bodyRows = headerRow === undefined ? block.rows : block.rows.slice(1);
  return (
    <Table appearance="line" size="md">
      {block.caption === undefined ? null : (
        <Table.Caption>
          <SpansView spans={block.caption} />
        </Table.Caption>
      )}
      {!columnHeaders && headerRow === undefined ? null : (
        <Table.Header>
          {columnHeaders ? (
            <Table.Row>
              {rowLabels ? <Table.ColumnHeader>{labels.content.comparisonRows}</Table.ColumnHeader> : null}
              {block.columns.map(({ header, key, unit }) => (
                <Table.ColumnHeader key={key}>{withUnit(header, unit)}</Table.ColumnHeader>
              ))}
            </Table.Row>
          ) : null}
          {headerRow === undefined ? null : (
            <Table.Row>
              {rowLabels ? <Table.ColumnHeader>{withUnit(headerRow.label, headerRow.unit)}</Table.ColumnHeader> : null}
              {block.columns.map(({ key }) => (
                <Table.ColumnHeader key={key}>
                  <SpansView spans={headerRow.cells[key] ?? []} />
                </Table.ColumnHeader>
              ))}
            </Table.Row>
          )}
        </Table.Header>
      )}
      <Table.Body>
        {bodyRows.map((row) => (
          <Table.Row key={row.id}>
            {rowLabels ? <Table.ColumnHeader scope="row">{withUnit(row.label, row.unit)}</Table.ColumnHeader> : null}
            {block.columns.map(({ key }) => (
              <Table.Cell key={key}>
                <SpansView spans={row.cells[key] ?? []} />
              </Table.Cell>
            ))}
          </Table.Row>
        ))}
      </Table.Body>
    </Table>
  );
};

const Media = ({
  block,
  labels,
}: LabelProps & { readonly block: Extract<RenderBlock, { readonly kind: 'mediaPlacement' }> }) => (
  // An image is shown only when its owner delivered an address; without one only the editor's words are, never a made-up image.
  <figure>
    {block.media.kind === 'DELIVERED' ? (
      <img alt={block.decorative ? '' : (block.alt ?? '')} src={block.media.src} />
    ) : null}
    {block.media.kind === 'BLOCKED_UPSTREAM' && !block.decorative ? <p>{labels.content.mediaUnavailable}</p> : null}
    {block.alt === undefined || block.media.kind === 'DELIVERED' ? null : <p>{block.alt}</p>}
    <Paragraph spans={block.summary} />
    {block.caption === undefined ? null : (
      <figcaption>
        <SpansView spans={block.caption} />
      </figcaption>
    )}
    <Paragraph spans={block.transcript} />
  </figure>
);

/** One block, whatever its kind: every kind of the published text has its own rendering, and none is skipped. */
const BlockView = ({ block, labels }: LabelProps & { readonly block: RenderBlock }) =>
  Match.value(block).pipe(
    Match.discriminatorsExhaustive('kind')({
      banner: (banner) => (
        <section>
          <h2>{banner.headline}</h2>
          <Paragraph spans={banner.text} />
          {banner.href === undefined ? null : <Link href={banner.href}>{banner.linkText ?? banner.headline}</Link>}
        </section>
      ),
      blockReference: (reference) => (
        <section>
          <h2>{reference.title}</h2>
          {reference.attribution === undefined ? null : (
            <AttributionView attribution={reference.attribution} labels={labels} />
          )}
          {reference.blocks.map((inner) => (
            <BlockView block={inner} key={inner.id} labels={labels} />
          ))}
        </section>
      ),
      bulletList: ({ items }) => (
        <ul>
          <ListItems items={items} />
        </ul>
      ),
      collectionItem: (item) => (
        <section>
          {item.label === undefined ? null : <h3>{item.label}</h3>}
          <Paragraph spans={item.text} />
          {item.href === undefined ? null : <Link href={item.href}>{item.label ?? item.href}</Link>}
        </section>
      ),
      comparisonTable: (table) => <ComparisonTable block={table} labels={labels} />,
      heading: ({ level, text }) => <HeadingView level={level} text={text} />,
      marketing: (marketing) => (
        <section>
          <h2>{marketing.headline}</h2>
          <Paragraph spans={marketing.sellingArgument} />
          <Paragraph spans={marketing.topicalText} />
        </section>
      ),
      mediaPlacement: (media) => <Media block={media} labels={labels} />,
      paragraph: ({ spans }) => <Paragraph spans={spans} />,
      procedure: ({ steps }) => (
        <ol>
          <ListItems items={steps} />
        </ol>
      ),
      questionAnswer: (qa) => (
        <section>
          <h3>{qa.question}</h3>
          <Paragraph spans={qa.answer} />
          {qa.otherPhrasings.length === 0 ? null : (
            <p>
              {labels.content.otherPhrasings}: {qa.otherPhrasings.join(' · ')}
            </p>
          )}
        </section>
      ),
      testResult: (result) => (
        <section>
          <Paragraph spans={result.findings} />
          <dl>
            <Fact label={labels.content.conditions} value={result.conditions} />
            <Fact label={labels.content.method} value={result.method} />
            <Fact label={labels.content.testedOn} value={result.testedOn} />
            {result.source === undefined ? null : (
              <>
                <dt>{labels.content.sources}</dt>
                <dd>
                  <SourceView source={result.source} />
                </dd>
              </>
            )}
          </dl>
        </section>
      ),
    }),
  );

/** One published text: its title, provenance and every block in the order they were published. */
export const SectionView = ({
  labels,
  section,
  titled,
}: LabelProps & {
  readonly section: RenderContentSection;
  /** False when the page's own heading already is this text's title. */
  readonly titled: boolean;
}) => (
  <article>
    {titled ? <h2>{section.title}</h2> : null}
    {section.attribution === undefined ? null : <AttributionView attribution={section.attribution} labels={labels} />}
    {section.legal === undefined ? null : (
      <dl>
        <Fact label={labels.content.legalPurpose} value={section.legal.purpose} />
        <Fact label={labels.content.legalContext} value={section.legal.context} />
      </dl>
    )}
    {section.blocks.map((block) => (
      <BlockView block={block} key={block.id} labels={labels} />
    ))}
  </article>
);
