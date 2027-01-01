import { expect, it } from 'effect-rstest';
import { makeRefusalWindow } from '../../api/auth/db/access-refusals.ts';

it('bounds rotating sources and reports suppressed attempts on the next sample', () => {
  const admit = makeRefusalWindow();
  expect(admit('192.0.2.1', 'api_key_refused', 0)).toEqual({ overflowCount: 0, suppressedCount: 0 });
  expect(admit('192.0.2.1', 'mcp_refused', 1)).toEqual({ overflowCount: 0, suppressedCount: 0 });
  for (let i = 0; i < 100; i += 1) {
    expect(admit('192.0.2.1', 'api_key_refused', i)).toBeNull();
  }
  expect(admit('192.0.2.1', 'api_key_refused', 60_000)).toEqual({ overflowCount: 0, suppressedCount: 100 });
  let writes = 0;
  for (let i = 0; i < 5000; i += 1) {
    if (admit(`192.0.2.1:device-${i}`, 'api_key_refused', 60_001) !== null) {
      writes += 1;
    }
  }
  expect(writes).toBe(4095);
  expect(admit('rotated', 'mcp_refused', 119_999)).toBeNull();
  expect(admit('rotated', 'mcp_refused', 120_000)).toEqual({ overflowCount: 906, suppressedCount: 0 });
});
