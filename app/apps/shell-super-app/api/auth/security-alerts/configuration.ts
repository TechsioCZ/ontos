import { Config, Duration, Effect, Schema } from 'effect';

import { SECURITY_ALERT_RULES } from './finding.ts';

const AtLeastOne = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1));
const threshold = (name: string, fallback: number) =>
  Config.schema(AtLeastOne, `ONTOS_SECURITY_ALERT_${name}`).pipe(Config.withDefault(fallback));

const listed = (value: string): readonly string[] =>
  value
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
const decodeRules = Schema.decodeUnknownEffect(Schema.Array(Schema.Literals(SECURITY_ALERT_RULES)));

/** Every limit the rules compare with. docs/architecture/SECURITY_ALERTS.md gives the reason for each default. */
export const securityAlertThresholds = Config.all({
  automatedSignIns: threshold('AUTOMATED_SIGN_INS', 3),
  credentialChanges: threshold('CREDENTIAL_CHANGES', 1),
  customerDetails: threshold('CUSTOMER_DETAILS', 100),
  customerRecords: threshold('CUSTOMER_RECORDS', 1000),
  disabledRules: Config.String('ONTOS_SECURITY_ALERT_DISABLED_RULES').pipe(
    Config.withDefault(''),
    Config.mapEffect((value) =>
      decodeRules(listed(value)).pipe(Effect.mapError((issue) => new Config.ConfigError(issue))),
    ),
  ),
  downloadedFiles: threshold('DOWNLOADED_FILES', 20),
  endedSessionAccounts: threshold('ENDED_SESSION_ACCOUNTS', 2),
  endedSessions: threshold('ENDED_SESSIONS', 25),
  endedSessionsOutsideApp: threshold('ENDED_SESSIONS_OUTSIDE_APP', 5),
  exportedRecords: threshold('EXPORTED_RECORDS', 1),
  failedAccountsPerSource: threshold('FAILED_ACCOUNTS_PER_SOURCE', 5),
  failedSignIns: threshold('FAILED_SIGN_INS', 10),
  failureWindowMinutes: threshold('FAILURE_WINDOW_MINUTES', 15),
  historyDays: threshold('HISTORY_DAYS', 30),
  historyFactor: threshold('HISTORY_FACTOR', 3),
  learningDays: threshold('LEARNING_DAYS', 14),
  lostEvidence: threshold('LOST_EVIDENCE', 1),
  /** Accounts, by user ID, whose alerts are recorded but not sent unless critical; for known test accounts. */
  quietAccounts: Config.String('ONTOS_SECURITY_ALERT_QUIET_ACCOUNTS').pipe(Config.withDefault(''), Config.map(listed)),
  refusedKeys: threshold('REFUSED_KEYS', 20),
  refusedSessions: threshold('REFUSED_SESSIONS', 1000),
  sharedAddressDevices: threshold('SHARED_ADDRESS_DEVICES', 5),
  truncations: threshold('TRUNCATIONS', 1),
});
export type SecurityAlertThresholds = Effect.Success<typeof securityAlertThresholds>;

export const securityAlertFollowUp = Config.Duration('ONTOS_SECURITY_ALERT_FOLLOW_UP').pipe(
  Config.withDefault(Duration.hours(2)),
);

/** How the worker groups and limits its e-mails. */
export interface SecurityAlertDelivery {
  readonly emailsPerHour: number;
  /**
   * How long the next e-mail about the same account waits unless it is more severe: this for a serious one, a quarter of
   * it for a critical one, and until the next day in Prague for one that only asks for a check.
   */
  readonly followUp: Duration.Duration;
  /** Of `emailsPerHour`, kept for critical incidents, so noise cannot use up the whole hour. */
  readonly reservedForCritical: number;
  /** Alerts raised this close together travel in one e-mail. */
  readonly settle: Duration.Duration;
}
