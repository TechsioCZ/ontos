import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { LOG_SOURCES } from './query-retention.mts';
import type { LogReading } from './query-retention.mts';
import { sinkInventory, trackReadings } from './sinks.mts';

const unreadable: LogReading = { _tag: 'LogUnreadable', reason: 'zcli exit 1' };
const empty: LogReading = { _tag: 'LogLines', limit: 10, lines: [] };
it.effect('distinguishes lines read from empty, failed and missing reads', () =>
  Effect.sync(() => {
    const entries = sinkInventory(
      LOG_SOURCES,
      new Map<string, LogReading>([
        ['app/application', { _tag: 'LogLines', limit: 10, lines: ['one', 'two', 'three'] }],
        ['app/webserver', empty],
        ['storefront/application', unreadable],
      ]),
    );
    expect(entries.slice(0, 5).map(({ coverage }) => coverage)).toEqual([
      'covered',
      'empty',
      'unreadable',
      'unreadable',
      'unreadable',
    ]);
    expect(entries[0]?.why).toMatch(/^3 lines/u);
    expect(entries[2]?.why).toBe(unreadable.reason);
  }),
);
it.effect('separates uninspected exports and read evidence from absent sinks', () =>
  Effect.sync(() => {
    const entries = sinkInventory(LOG_SOURCES, new Map());
    expect(entries.filter(({ coverage }) => coverage === 'not-covered').map(({ sink }) => sink)).toEqual([
      'Shell super-app OpenTelemetry log export (OTLP)',
      'Shell super-app VictoriaMetrics metric export',
      'Core read evidence (core.data_access_events)',
    ]);
    expect(entries.filter(({ coverage }) => coverage === 'absent')).toHaveLength(3);
  }),
);
it.effect('keeps only the latest reading for a source', () =>
  Effect.gen(function* latest() {
    const seen = new Map<string, LogReading>();
    const source = { messageType: 'APPLICATION', service: 'app' } as const;
    const readings = [empty, unreadable];
    const read = trackReadings(() => Effect.sync(() => readings.shift() ?? empty), seen);
    yield* read(source);
    yield* read(source);
    expect([...seen]).toEqual([['app/application', unreadable]]);
  }),
);
