import { expect } from 'e2e';
import { DateTime, Option, Schema } from 'effect';

import { appNavigationLink, contextSwitch, contextSwitchPanel, showApp } from '../support/shell-frame-page.ts';
import { test } from '../support/shell-page.ts';
import type { ShellPage } from '../support/shell-page.ts';
import { signIn } from '../support/demo/session.ts';

const pathOf = ({ browser }: ShellPage) => browser.evaluate(() => location.pathname);
const queryOf = ({ browser }: ShellPage, name: string) =>
  browser.evaluate((key) => new URLSearchParams(location.search).get(key), name);

const openNavigation = (page: ShellPage, app: string, path: string) =>
  test.step(`Open ${path}`, async () => {
    await showApp(page, app);
    await appNavigationLink(page, `a[href="/en/${path}"]`).click();
    await expect.poll(() => pathOf(page)).toBe(`/en/${path}`);
  });

const records = (page: ShellPage, owner: string, navigate: () => ReturnType<typeof openNavigation>) =>
  test.step(`Read ${owner}`, async () => {
    const [response] = await Promise.all([page.browser.waitForResponse(`**/${owner}-api/reads/records`), navigate()]);
    expect(response).toBeOK();
    const body: unknown = await response.json();
    return body;
  });
const ref = Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('ResourceId')) });
const prospect = 'Kavárna Na Nábřeží s.r.o.';

test.beforeEach(async ({ page }) => {
  await signIn(page, 'management@najempark.demo');
  const company = page.browser.locator(
    '[role="dialog"] [role="option"][data-value="option:71000000-0000-4000-8000-000000000021"]',
  );
  await contextSwitch(page).click();
  await company.click();
  await expect(contextSwitchPanel(page)).toBeHidden();
  await contextSwitch(page).click();
  await expect(company).toHaveAttribute('aria-selected', 'true');
  await page.browser.keyboard.press('Escape');
});

test('finds the rental prospect and reads its space requirements and primary contact', async ({ page }) => {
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
  expect(clients.contacts).toContain({ clientId: customer.id, email, primary: true });
  const main = page.screen.getByRole('main');
  await main.getByRole('searchbox').fill('91000211');
  await page.browser.locator('main table tbody tr').click();
  await expect.poll(() => queryOf(page, 'klient')).toBe(customer.id);
  await expect(page.browser.locator('role=dialog >> [class~="icon-[mdi--note-text-outline]"] + p')).toBeVisible();
  await expect(page.browser.locator(`role=dialog >> a[href="mailto:${email}"]`)).toBeVisible();
});

test('reads the R101 viewing and floor-plan email and opens the linked prospect', async ({ page }) => {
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
    const row = `main table:has(caption) tbody tr >> nth=${index}`;
    await expect(page.browser.locator(`${row} >> time`)).toHaveAttribute(
      'datetime',
      DateTime.formatIso(item.occurredAt),
    );
    return { counterpartyRef: item.counterpartyRef, row };
  };
  const viewing = await interaction('MEETING', 'R101: prohlídka s kavárnou, ověřit odvětrání a přístup do skladu.');
  const email = await interaction('EMAIL', 'R101: kavárně zaslán půdorys prostoru a návrh termínu dalšího jednání.');
  expect(email.counterpartyRef).toEqual(viewing.counterpartyRef);
  const [response] = await Promise.all([
    page.browser.waitForResponse('**/reads/counterparty-read'),
    page.browser.locator(`${email.row} >> role=button`).click(),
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
  await expect(page.browser.locator('main article:has(dl) h2')).toBeVisible();
});

test('finds facility equipment assigned to Riverside R101', async ({ page }) => {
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
    await records(page, 'facility-operations', () => page.browser.locator('main a[href="/en/provoz/majetek"]').click()),
  );
  const desk = data.agendas.assets.state.assets.find((item) => item.inventoryNumber === 'VYB-005');
  if (!desk?.location) {
    throw new Error('Missing VYB-005 placement');
  }
  expect(desk.name).toBe('Recepční pult a vybavení vstupní haly');
  expect(desk.location.kind).toBe('unit');
  expect(desk.location.label.replace(/ \([^)]*\)$/u, '')).toBe('Riverside Office Park › Obchodní prostor R101');
  const register = '[role="tabpanel"]:has(#assets-acquired-from)';
  await page.browser.locator(`${register} input[name="search"]`).fill(desk.inventoryNumber);
  await page.browser.locator(`${register} table tbody tr`).click();
  await expect(page.browser.locator(`a[href="/en/nemovitosti?resourceId=${desk.location.id}"]`)).toBeVisible();
});

test('keeps the rental open pipeline unchanged when the reporting period changes', async ({ page }) => {
  const tally = Schema.Struct({ count: Schema.Int, stage: Schema.String, valueMinor: Schema.Int });
  const read = Schema.decodeUnknownSync(Schema.Struct({ indicators: Schema.Struct({ byStage: Schema.Array(tally) }) }));
  const { indicators } = read(
    await records(page, 'sales-pipeline', () => openNavigation(page, 'sales', 'prehledy/statistiky')),
  );
  const open = indicators.byStage.filter((item) => !['WON', 'LOST'].includes(item.stage));
  expect(open.map((item) => item.count)).toEqual([1, 1, 1, 1]);
  expect(open.map((item) => item.valueMinor)).toContain(62_400_000);
  const stages = 'main dl[aria-label]:has(> div > dt + dd + dd)';
  await expect(page.browser.locator(`${stages} dt`)).toHaveCount(open.length);
  const before = await page.browser.locator(stages).textContent();
  const month = page.browser.locator('main fieldset button[aria-pressed]').first();
  await month.click();
  await expect(month).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(async () => {
      const [from, to] = await Promise.all([queryOf(page, 'from'), queryOf(page, 'to')]);
      return Date.parse(to ?? '') - Date.parse(from ?? '');
    })
    .toBe(29 * 86_400_000);
  await expect.poll(() => page.browser.locator(stages).textContent()).toBe(before);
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

test('opens Riverside unit R101 and retains its capacity on reload', async ({ page }) => {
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
  await page.browser.locator('main article h2 button').nth(index).click();
  const shownResource = () => queryOf(page, 'resourceId');
  await expect.poll(shownResource).toBe(propertyId);
  const units = data.units.filter(
    (item) =>
      item.propertyRef.resourceId === propertyId && item.archive === undefined && item.lifecycleState !== 'RETIRED',
  );
  const position = units.findIndex((item) => item.code === 'R101');
  const unit = units[position];
  if (!unit) {
    throw new Error('Riverside R101 missing from the hierarchy');
  }
  const selected = page.browser.locator('main nav:has(> button) >> div > div > div > button').nth(position);
  await selected.click();
  await expect.poll(shownResource).toBe(unit.unitRef.resourceId);
  const reloaded = readPortfolio(
    await records(page, 'property-portfolio', async () => {
      await page.browser.reload();
    }),
  );
  await expect.poll(shownResource).toBe(unit.unitRef.resourceId);
  await expect(page.browser.locator('main nav > button')).toBeVisible();
  await expect(selected).toHaveAttribute('aria-current', 'page');
  expect(reloaded.units.find((item) => item.unitRef.resourceId === unit.unitRef.resourceId)).toMatchObject({
    capacity: Option.some(40),
    code: 'R101',
    propertyRef: property.propertyRef,
  });
  await expect(page.browser.locator('main h2 + p + dl > div:nth-child(2) dd')).toBeVisible();
});
