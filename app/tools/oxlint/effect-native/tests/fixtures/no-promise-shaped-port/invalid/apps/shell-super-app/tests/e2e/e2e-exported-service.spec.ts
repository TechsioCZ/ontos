// expect-count: 1
import { test } from 'e2e';

export async function ownedService() {
  return 'owned';
}
test('an exported service stays owned', async () => {
  await ownedService();
});
