import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { DateTime, Option, Schema } from 'effect';
import { appNavigation, contextSwitch, contextSwitchPanel, showApp } from '../support/shell-frame-page';
import { demoUiTest } from './session';

const openNavigation = (page: Page, app: string, path: string) =>
  demoUiTest.step(`Open ${path}`, async () => {
    await showApp(page, app);
    await appNavigation(page).locator(`a[href="/en/${path}"]`).click();
    await expect(page).toHaveURL((url) => url.pathname === `/en/${path}`);
  });

const records = (page: Page, owner: string, navigate: () => ReturnType<typeof openNavigation>) =>
  demoUiTest.step(`Read ${owner}`, async () => {
    const [response] = await Promise.all([page.waitForResponse(`**/${owner}-api/reads/records`), navigate()]);
    expect(response.ok()).toBe(true);
    const body: unknown = await response.json();
    return body;
  });
const ref = Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('ResourceId')) });
const prospect = 'Kavárna Na Nábřeží s.r.o.';

demoUiTest.beforeEach(async ({ page, signIn }) => {
  await signIn('management@najempark.demo');
  const company = contextSwitchPanel(page).locator(
    '[role="option"][data-value="option:71000000-0000-4000-8000-000000000021"]',
  );
  await contextSwitch(page).click();
  await company.click();
  await expect(contextSwitchPanel(page)).toBeHidden();
  await contextSwitch(page).click();
  await expect(company).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
});

demoUiTest('finds the rental prospect and reads its space requirements and primary contact', async ({ page }) => {
  const client = Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    note: Schema.optionalKey(Schema.String),
    regNo: Schema.optionalKey(Schema.String),
  });
  const contact = Schema.Struct({
    clientId: Schema.String.pipe(Schema.brand('ClientId')),
    email: Schema.optionalKey(Schema.String),
    primary: Schema.optionalKey(Schema.Boolean),
  });
  const read = Schema.decodeUnknownSync(
    Schema.Struct({
      state: Schema.Struct({
        clients: Schema.Struct({ contacts: Schema.Array(contact), items: Schema.Array(client) }),
      }),
    }),
  );
  const {
    state: { clients },
  } = read(await records(page, 'crm', () => openNavigation(page, 'sales', 'crm/klienti')));
  const customer = clients.items.find((item) => item.regNo === '91000211');
  if (!customer) {
    throw new Error('Missing prospect 91000211');
  }
  expect(customer).toMatchObject({
    name: prospect,
    note: 'Hledá obchodní prostor v přízemí s výlohou, 60–80 m², nástup od ledna 2027.',
  });
  const email = 'jana.koubkova@kavarna-nabrezi.demo';
  expect(clients.contacts).toContainEqual({ clientId: customer.id, email, primary: true });
  const main = page.getByRole('main');
  await main.getByRole('searchbox').fill('91000211');
  await main.locator('table tbody tr').click();
  await expect(page).toHaveURL((url) => url.searchParams.get('klient') === customer.id);
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('[class~="icon-[mdi--note-text-outline]"] + p')).toBeVisible();
  await expect(dialog.locator(`a[href="mailto:${email}"]`)).toBeVisible();
});

demoUiTest('reads the R101 viewing and floor-plan email and opens the linked prospect', async ({ page }) => {
  const activity = Schema.Struct({
    counterpartyRef: Schema.optionalKey(ref),
    kind: Schema.String,
    occurredAt: Schema.DateTimeUtcFromString,
    summary: Schema.String,
  });
  const read = Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(activity) }));
  const { items } = read(await records(page, 'crm-activities', () => openNavigation(page, 'sales', 'aktivity')));
  const interaction = async (kind: string, summary: string) => {
    const index = items.findIndex((item) => item.kind === kind && item.summary === summary);
    const item = items[index];
    if (!item?.counterpartyRef) {
      throw new Error(`Missing R101 ${kind} counterparty`);
    }
    const row = page.locator('main table:has(caption) tbody tr').nth(index);
    await expect(row.locator('time')).toHaveAttribute('datetime', DateTime.formatIso(item.occurredAt));
    return { counterpartyRef: item.counterpartyRef, row };
  };
  const viewing = await interaction('MEETING', 'R101: prohlídka s kavárnou, ověřit odvětrání a přístup do skladu.');
  const email = await interaction('EMAIL', 'R101: kavárně zaslán půdorys prostoru a návrh termínu dalšího jednání.');
  expect(email.counterpartyRef).toEqual(viewing.counterpartyRef);
  const [response] = await Promise.all([
    page.waitForResponse('**/reads/counterparty-read'),
    email.row.getByRole('button').click(),
  ]);
  const card = Schema.decodeUnknownSync(
    Schema.Struct({
      counterpartyRef: ref,
      party: Schema.Struct({ displayName: Schema.String, partyType: Schema.String }),
    }),
  );
  expect(card(await response.json())).toEqual({
    counterpartyRef: email.counterpartyRef,
    party: { displayName: prospect, partyType: 'ORGANIZATION' },
  });
  await expect(page.locator('main article:has(dl) h2')).toBeVisible();
});

demoUiTest('finds facility equipment assigned to Riverside R101', async ({ page }) => {
  await openNavigation(page, 'facility', 'provoz/prehled');
  const asset = Schema.Struct({
    inventoryNumber: Schema.String,
    location: Schema.optionalKey(Schema.Struct({ id: Schema.String, kind: Schema.String, label: Schema.String })),
    name: Schema.String,
  });
  const read = Schema.decodeUnknownSync(
    Schema.Struct({
      agendas: Schema.Struct({ assets: Schema.Struct({ state: Schema.Struct({ assets: Schema.Array(asset) }) }) }),
    }),
  );
  const data = read(
    await records(page, 'facility-operations', () => page.locator('main a[href="/en/provoz/majetek"]').click()),
  );
  const desk = data.agendas.assets.state.assets.find((item) => item.inventoryNumber === 'VYB-005');
  if (!desk?.location) {
    throw new Error('Missing VYB-005 placement');
  }
  expect(desk.name).toBe('Recepční pult a vybavení vstupní haly');
  expect(desk.location.kind).toBe('unit');
  expect(desk.location.label.replace(/ \([^)]*\)$/u, '')).toBe('Riverside Office Park › Obchodní prostor R101');
  const register = page.getByRole('tabpanel').filter({ has: page.locator('#assets-acquired-from') });
  await register.locator('input[name="search"]').fill(desk.inventoryNumber);
  await register.locator('table tbody tr').click();
  await expect(page.locator(`a[href="/en/nemovitosti?resourceId=${desk.location.id}"]`)).toBeVisible();
});

demoUiTest('keeps the rental open pipeline unchanged when the reporting period changes', async ({ page }) => {
  const tally = Schema.Struct({ count: Schema.Int, stage: Schema.String, valueMinor: Schema.Int });
  const read = Schema.decodeUnknownSync(Schema.Struct({ indicators: Schema.Struct({ byStage: Schema.Array(tally) }) }));
  const { indicators } = read(
    await records(page, 'sales-pipeline', () => openNavigation(page, 'sales', 'prehledy/statistiky')),
  );
  const open = indicators.byStage.filter((item) => !['WON', 'LOST'].includes(item.stage));
  expect(open.map((item) => item.count)).toEqual([1, 1, 1, 1]);
  expect(open.map((item) => item.valueMinor)).toContain(62_400_000);
  const stages = page.locator('main dl[aria-label]:has(> div > dt + dd + dd)');
  await expect(stages.locator('dt')).toHaveCount(open.length);
  const before = await stages.screenshot();
  const month = page.locator('main fieldset button[aria-pressed]').first();
  await month.click();
  await expect(month).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(
    (url) =>
      Date.parse(url.searchParams.get('to') ?? '') - Date.parse(url.searchParams.get('from') ?? '') === 29 * 86_400_000,
  );
  await expect.poll(() => stages.screenshot()).toEqual(before);
});

const propertySchema = Schema.Struct({
  archive: Schema.optionalKey(Schema.Unknown),
  code: Schema.String,
  lifecycleState: Schema.String,
  propertyRef: ref,
});
const readPortfolio = Schema.decodeUnknownSync(
  Schema.Struct({
    properties: Schema.Array(propertySchema),
    units: Schema.Array(
      Schema.Struct({ ...propertySchema.fields, capacity: Schema.OptionFromNullOr(Schema.Int), unitRef: ref }),
    ),
  }),
);

demoUiTest('opens Riverside unit R101 and retains its capacity on reload', async ({ page }) => {
  const data = readPortfolio(
    await records(page, 'property-portfolio', () => openNavigation(page, 'realEstate', 'nemovitosti')),
  );
  const properties = data.properties.filter(
    (item) => item.archive === undefined && ['ACTIVE', 'PLANNED'].includes(item.lifecycleState),
  );
  const index = properties.findIndex((item) => item.code === 'RIVERSIDE');
  const property = properties[index];
  if (!property) {
    throw new Error('Riverside missing from the portfolio');
  }
  const propertyId = property.propertyRef.resourceId;
  await page.locator('main article h2 button').nth(index).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('resourceId') === propertyId);
  const units = data.units.filter(
    (item) =>
      item.propertyRef.resourceId === propertyId && item.archive === undefined && item.lifecycleState !== 'RETIRED',
  );
  const position = units.findIndex((item) => item.code === 'R101');
  const unit = units[position];
  if (!unit) {
    throw new Error('Riverside R101 missing from the hierarchy');
  }
  const hierarchy = page.locator('main nav:has(> button)');
  const selected = hierarchy.locator('div > div > div > button').nth(position);
  await selected.click();
  const selectedUrl = (url: URL) => url.searchParams.get('resourceId') === unit.unitRef.resourceId;
  await expect(page).toHaveURL(selectedUrl);
  const reloaded = readPortfolio(
    await records(page, 'property-portfolio', async () => {
      await page.reload();
    }),
  );
  await expect(page).toHaveURL(selectedUrl);
  await expect(hierarchy.locator(':scope > button')).toBeVisible();
  await expect(selected).toHaveAttribute('aria-current', 'page');
  expect(reloaded.units.find((item) => item.unitRef.resourceId === unit.unitRef.resourceId)).toMatchObject({
    capacity: Option.some(40),
    code: 'R101',
    propertyRef: property.propertyRef,
  });
  await expect(page.locator('main h2 + p + dl > div:nth-child(2) dd')).toBeVisible();
});
