// expect-count: 1
import type { Screen } from 'e2e';
import { test } from './fixtures.ts';

async function ownedService(screen: Screen) {
  await screen.getByText('owned').click();
}
test('a relative test is no runner unless the suite imports e2e', async ({ screen }) => {
  await ownedService(screen);
});
