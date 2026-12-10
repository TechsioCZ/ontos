/*
 * SEC-02 (#1427): what a trace or metric exporter would read of a process is scanned for every value the run handled
 * that no telemetry may repeat, and for the identifiers a URL path carries. The scan is pure, so a proof of the span
 * and metric surface of a runtime and the composed log scan use the one definition.
 */

/** The values a run handled, by what they are: a credential, a session, a module key or a personal value. */
export type SecretsByValue = ReadonlyMap<string, string>;

/** Every secret and identifier of `secrets` and `identifiers` that `surface` repeats, as a finding. */
export const leaksOfTelemetry = (
  secrets: SecretsByValue,
  identifiers: ReadonlyMap<string, string>,
  surface: string,
): readonly string[] => {
  const found: string[] = [];
  for (const [value, name] of secrets) {
    if (surface.includes(value)) {
      found.push(`${name} in the telemetry`);
    }
  }
  for (const [value, name] of identifiers) {
    if (surface.includes(value)) {
      found.push(`${name} in the telemetry`);
    }
  }
  // Any signed assertion, whether or not the run held it.
  if (/eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{20,}/u.test(surface)) {
    found.push('a signed token in the telemetry');
  }
  return [...new Set(found)];
};
