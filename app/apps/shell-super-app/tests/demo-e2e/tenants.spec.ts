import { randomUUID } from 'node:crypto';

import { expect } from 'e2e';
import type { Locator } from 'e2e';
import { Schema } from 'effect';

import { appNavigationLink, contextSwitch, showApp } from '../support/shell-frame-page.ts';
import { test } from '../support/shell-page.ts';
import type { ShellPage } from '../support/shell-page.ts';
import { signIn } from '../support/demo/session.ts';

const tenants = [
  {
    company: '24977bd3-dc84-5557-91f1-038659a695ac',
    slug: 'local-demo-dilna',
    tenant: 'df7f5c52-64ba-58c2-8829-11fc8cd6d995',
    title: 'Regály na míru – Upřesnit rozměry',
  },
  {
    company: '4c4147fc-0a00-562f-9682-d498d9adc5aa',
    slug: 'local-demo-studio',
    tenant: '31dd7b0e-a889-5457-9b80-e70aeab9cf13',
    title: 'Jarní katalog – Převzít zadání',
  },
];
const task = Schema.Struct({
  archivedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  ref: Schema.Struct({
    resourceId: Schema.String.pipe(Schema.brand('TaskId')),
    tenantId: Schema.String.pipe(Schema.brand('TenantId')),
  }),
  state: Schema.String,
  title: Schema.String,
});
const records = Schema.decodeUnknownSync(Schema.Struct({ canWrite: Schema.Boolean, items: Schema.Array(task) }));
const changed = Schema.decodeUnknownSync(Schema.Struct({ task }));
const openTasks = (page: ShellPage) =>
  test.step('Open tasks', async () => {
    const response = page.browser.waitForResponse('**/work-tasks-api/reads/records');
    await showApp(page, 'team');
    await appNavigationLink(page, 'a[href="/en/ukoly"]').click();
    await expect(page.browser).toHaveURL(/\/en\/ukoly$/u);
    await expect(page.browser.locator('#task-search')).toBeVisible();
    const result = await response;
    return records(await result.json());
  });
const create = (page: ShellPage) => page.browser.locator('main header:has(h1) button.bg-button-bg-primary-base');
const action = (page: ShellPage, icon: string) =>
  page.browser.locator(`table [data-part="actions-cell-content"] button:has([class~="icon-[mdi--${icon}-outline]"])`);

for (const { company, slug, tenant, title } of tenants) {
  for (const role of ['owner', 'reader']) {
    test(`${slug}: ${role} sees only their company's seeded tasks`, async ({ page }) => {
      await signIn(page, `${role}@${slug}.example`);
      await contextSwitch(page).click();
      await expect(
        page.browser.locator(`[role="dialog"] [role="option"][data-value="option:${company}"]`),
      ).toHaveAttribute('aria-selected', 'true');
      await page.browser.keyboard.press('Escape');
      const { canWrite, items } = await openTasks(page);
      expect(canWrite).toBe(role === 'owner');
      expect(items.every((item) => item.ref.tenantId === tenant)).toBe(true);
      const seeded = items.filter((item) => item.title.startsWith('[local-demo-'));
      expect(seeded).toHaveLength(24);
      expect(seeded.every((item) => item.title.startsWith(`[${slug}:`))).toBe(true);
      expect(seeded.map((item) => item.title)).toContain(`[${slug}:1.1] ${title}`);
      await page.browser.locator('#task-search').fill(`[${slug}:`);
      await expect(page.browser.locator('table tbody tr')).toHaveCount(24);
      if (role === 'reader') {
        await expect(create(page)).toHaveCount(0);
        await expect(page.browser.locator('table [data-part="actions-cell-content"]')).toHaveCount(0);
      } else {
        await expect(create(page)).toBeEnabled();
        await expect(action(page, 'pencil')).toHaveCount(24);
        await expect(action(page, 'pencil').first()).toBeEnabled();
      }
    });
  }
}

test('a Modrá dílna owner can create, complete and archive a task', async ({ page }) => {
  const title = `Browser test task lifecycle ${randomUUID()}`;
  const change = async (control: Locator, state: string) => {
    const [response] = await Promise.all([
      page.browser.waitForResponse('**/work-tasks/actions/apply-command'),
      control.click(),
    ]);
    const result = changed(await response.json()).task;
    expect(result).toMatchObject({ state, title });
    return result;
  };
  await signIn(page, 'owner@local-demo-dilna.example');
  await openTasks(page);
  await create(page).click();
  const dialog = page.screen.getByRole('dialog');
  const taskTitle = page.browser.locator('role=dialog >> #task-title');
  await taskTitle.fill(title);
  const { ref } = await change(page.browser.locator('role=dialog >> [data-save-state] > button'), 'NEW');
  await expect(dialog).toHaveCount(0);
  await page.browser.locator('#task-search').fill(title);
  const row = page.browser.locator('table tbody tr:has([data-part="actions-cell-content"])');
  await expect(row).toHaveCount(1);
  const started = await change(action(page, 'play'), 'IN_PROGRESS');
  expect(started.ref).toEqual(ref);
  const completed = await change(action(page, 'check-circle'), 'DONE');
  expect(completed.ref).toEqual(ref);
  await action(page, 'pencil').click();
  await expect(taskTitle).toHaveValue(title);
  const archived = await change(
    page.browser.locator(
      'role=dialog >> [data-surface-frame] div:has(> form:has(#task-title)) > div > button:has(+ span):not(:has([aria-haspopup]))',
    ),
    'DONE',
  );
  expect(archived).toMatchObject({ archivedAt: expect.any(String), ref });
  await page.browser.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  const hidden = page.browser.locator('input[name="showHidden"]');
  await page.browser.locator('label:has(input[name="showHidden"])').click();
  await expect(hidden).toBeChecked();
  await expect(row).toBeVisible();
});
