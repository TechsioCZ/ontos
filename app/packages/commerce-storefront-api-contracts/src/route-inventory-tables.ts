import type { storefrontRouteInventory } from './route-inventory.ts';

export const storefrontRouteTablesStart = '<!-- storefront-route-tables:start (generated from route-inventory.ts) -->';
export const storefrontRouteTablesEnd = '<!-- storefront-route-tables:end -->';

type Inventory = Pick<typeof storefrontRouteInventory, 'mountPrefix' | 'routes' | 'unpublished'>;

const stateLabel = { available: 'Available', 'blocked-on-owner': 'Blocked on owner', deferred: 'Deferred' } as const;
const issues = (numbers: readonly number[]) => (numbers.length === 0 ? 'none' : numbers.map((n) => `#${n}`).join(', '));
const escapeCell = (text: string) => text.replaceAll('|', String.raw`\|`);

/**
 * The route tables of the consumer document, written from the inventory so that a state, an owner gate or a test
 * path is stated once. The rows are not formatted: format the document with oxfmt after writing it.
 */
export const renderStorefrontRouteTables = ({ mountPrefix, routes, unpublished }: Inventory): string => {
  const routeRows = routes.map(({ availability, channels, method, path, routeKey }) => {
    const tests = [...availability.tests.positive, ...availability.tests.negative]
      .map(
        ({ file, rows }) => `\`${file.replace('apps/shell-super-app/tests/integration/', '')}\` (${rows.join(', ')})`,
      )
      .join('; ');
    const waiting = availability.waitingComponents
      .map(({ component, ownerIssues }) => `${component}: ${issues(ownerIssues)}`)
      .join('; ');
    const waitsOn =
      waiting === '' ? issues(availability.ownerIssues) : `${issues(availability.ownerIssues)} (${waiting})`;
    const cells = [
      `\`${routeKey}\``,
      `${method} \`${mountPrefix}${path}\``,
      channels.join(', '),
      stateLabel[availability.state],
      waitsOn,
      escapeCell(tests),
    ];
    return `| ${cells.join(' | ')} |`;
  });
  const unpublishedRows = unpublished.map(
    ({ operation, ownerIssues, reason, state }) =>
      `| \`${operation}\` | ${stateLabel[state]} | ${issues(ownerIssues)} | ${escapeCell(reason)} |`,
  );
  return [
    '| Route | Call | Channels | State | Waits on | Composed tests (acceptance rows) |',
    '| --- | --- | --- | --- | --- | --- |',
    ...routeRows,
    '',
    '| Not published | State | Waits on | Why |',
    '| --- | --- | --- | --- |',
    ...unpublishedRows,
  ].join('\n');
};
