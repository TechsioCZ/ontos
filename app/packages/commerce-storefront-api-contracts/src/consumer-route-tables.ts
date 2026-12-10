import type { StorefrontEndpoint } from './annotations.ts';

export const storefrontRouteTablesStart =
  '<!-- storefront-route-tables:start (generated from the Storefront API definition) -->';
export const storefrontRouteTablesEnd = '<!-- storefront-route-tables:end -->';

const stateLabel = { available: 'Available', 'blocked-on-owner': 'Blocked on owner' } as const;
const COMPOSED_TESTS = 'apps/shell-super-app/tests/integration/';
const issues = (numbers: readonly number[]) => (numbers.length === 0 ? 'none' : numbers.map((n) => `#${n}`).join(', '));
const escapeCell = (text: string) => text.replaceAll('|', String.raw`\|`);

/**
 * The route table of the consumer document, written from the endpoint annotations so that a state, an owner gate or
 * a test path is stated once, in the definition. The rows are not formatted: format the document with oxfmt after
 * writing it.
 */
export const renderStorefrontRouteTables = ({
  endpoints,
  mountPrefix,
}: {
  readonly endpoints: readonly StorefrontEndpoint[];
  readonly mountPrefix: string;
}): string => {
  const routeRows = endpoints.map(({ annotations, method, operationId, path }) => {
    const { acceptance, audience, availability } = annotations;
    const tests = [...acceptance.positive, ...acceptance.negative]
      .map(({ file, rows }) => `\`${file.replace(COMPOSED_TESTS, '')}\` (${rows.join(', ')})`)
      .join('; ');
    const waiting = availability.waitingComponents
      .map(({ component, ownerIssues }) => `${component}: ${issues(ownerIssues)}`)
      .join('; ');
    const waitsOn =
      waiting === '' ? issues(availability.ownerIssues) : `${issues(availability.ownerIssues)} (${waiting})`;
    const cells = [
      `\`${operationId}\``,
      `${method} \`${mountPrefix}${path}\``,
      audience.channels.join(', '),
      stateLabel[availability.state],
      waitsOn,
      escapeCell(tests),
    ];
    return `| ${cells.join(' | ')} |`;
  });
  return [
    '| Route | Call | Channels | State | Waits on | Composed tests (acceptance rows) |',
    '| --- | --- | --- | --- | --- | --- |',
    ...routeRows,
  ].join('\n');
};
