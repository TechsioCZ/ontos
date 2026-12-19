import { Effect, Schema } from 'effect';

import { LogUnreadableSchema, sourceLabel } from './query-retention.mts';
import type { LogRead, LogReading, LogSource } from './query-retention.mts';

/* Where a search question could be kept and how far the operator's log read reaches. zcli reads Zerops logs
 * for app, storefront and db18. apps/shell-super-app/modern.config.ts sets enableTelemetryExporters: true,
 * so UltraModern sends OTLP logs and VictoriaMetrics metrics to the configured endpoints or container-local
 * defaults below. Neither export is readable from the operator machine.
 */
const NOT_COVERED = 'not-covered';
export const SinkCoverageSchema = Schema.Literals(['covered', 'empty', 'unreadable', NOT_COVERED, 'absent']);
export const SinkEntrySchema = Schema.Struct({ coverage: SinkCoverageSchema, sink: Schema.String, why: Schema.String });
export type SinkEntry = typeof SinkEntrySchema.Type;

const OTHER_SINKS: readonly SinkEntry[] = [
  {
    coverage: NOT_COVERED,
    sink: 'Shell super-app OpenTelemetry log export (OTLP)',
    why: 'enableTelemetryExporters in apps/shell-super-app/modern.config.ts; sent to MODERN_TELEMETRY_OTLP_ENDPOINT or 127.0.0.1:4318 inside the app container, which the operator machine cannot read',
  },
  {
    coverage: NOT_COVERED,
    sink: 'Shell super-app VictoriaMetrics metric export',
    why: 'enableTelemetryExporters in apps/shell-super-app/modern.config.ts; sent to MODERN_TELEMETRY_VICTORIA_ENDPOINT or 127.0.0.1:8428 inside the app container, which the operator machine cannot read',
  },
  {
    coverage: NOT_COVERED,
    sink: 'Core read evidence (core.data_access_events)',
    why: 'a database table; every Commerce Search read declares evidence capture none and no read declares hash_only, but this sweep reads no database',
  },
  { coverage: 'absent', sink: 'APM or error-tracking agent', why: 'no such dependency in any package' },
  {
    coverage: 'absent',
    sink: 'external search, embedding or rerank provider',
    why: 'semantic.text-embedding, semantic.rerank and visual.image-embedding are not installed in the Commerce Search capability registry and no provider client exists',
  },
  {
    coverage: 'absent',
    sink: 'cache of search answers',
    why: 'Search never caches answers; the storefront edge shares only admission state for 5 s and the Search fast-path memo is keyed without the question',
  },
];

export const sinkInventory = (
  sources: readonly LogSource[],
  readings: ReadonlyMap<string, LogReading>,
): readonly SinkEntry[] => {
  const logs = sources.map((source): SinkEntry => {
    const label = sourceLabel(source);
    const sink = `Zerops log ${label}`;
    const reading = readings.get(label);
    if (reading === undefined) {
      return { coverage: 'unreadable', sink, why: 'never read' };
    }
    if (Schema.is(LogUnreadableSchema)(reading)) {
      return { coverage: 'unreadable', sink, why: reading.reason };
    }
    return reading.lines.length === 0
      ? { coverage: 'empty', sink, why: 'zcli returned no line: this sink may not exist for the service' }
      : { coverage: 'covered', sink, why: `${String(reading.lines.length)} lines read, none printed` };
  });
  return [...logs, ...OTHER_SINKS];
};

export const trackReadings =
  (read: LogRead, seen: Map<string, LogReading>): LogRead =>
  (source) =>
    read(source).pipe(Effect.tap((reading) => Effect.sync(() => seen.set(sourceLabel(source), reading))));
