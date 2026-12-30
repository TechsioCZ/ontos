import { expect } from 'e2e';
import { test } from './fixtures.ts';

const openCart = async (screen: { open: (path: string) => Promise<void> }) => {
  await screen.open('/cart');
};
test('a suite uses the test its fixtures file extends', async ({ screen }) => {
  await openCart(screen);
  expect(screen).toBeDefined();
});
