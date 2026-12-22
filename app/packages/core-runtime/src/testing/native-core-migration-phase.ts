/** Only complete fixed phase markers are retained from migration subprocess output. */
const phaseByMarker = new Map([
  ['[ontos-native-core-phase] connect-postgres', 'connect-postgres'],
  ['[ontos-native-core-phase] read-history', 'read-history'],
  ['[ontos-native-core-phase] check-snapshots', 'check-snapshots'],
  ['[ontos-native-core-phase] converge', 'converge'],
  ['[ontos-native-core-phase] lock', 'lock'],
  ['[ontos-native-core-phase] plan', 'plan'],
  ['[ontos-native-core-phase] apply', 'apply'],
  ['[ontos-native-core-phase] commit', 'commit'],
  ['[ontos-native-core-phase] drain', 'drain'],
]);

export const coreMigrationPhaseMarker = (line: string) => phaseByMarker.get(line);
