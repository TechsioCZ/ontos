import { Duration } from 'effect';

/** Stable: stored with every alert and named in the configuration and the runbook. */
export const SECURITY_ALERT_RULES = [
  'credential-change',
  'credential-change-outside-app',
  'sessions-ended-in-bulk',
  'auth-table-truncated',
  'new-device',
  'session-moved',
  'failed-sign-ins-account',
  'failed-sign-ins-source',
  'refused-access-burst',
  'personal-data-export',
  'unusual-customer-reads',
  'audit-evidence-lost',
] as const;
export type SecurityAlertRule = (typeof SECURITY_ALERT_RULES)[number];
export const SECURITY_ALERT_SEVERITIES = ['medium', 'high', 'critical'] as const;
export type SecurityAlertSeverity = (typeof SECURITY_ALERT_SEVERITIES)[number];
export const SEVERITY_RANK = { critical: 2, high: 1, medium: 0 } satisfies Record<SecurityAlertSeverity, number>;

/** The facts an alert e-mail may show. Never a customer, a secret, a token or the raw evidence. */
export interface SecurityAlertDetails {
  readonly accounts?: number;
  readonly address?: string;
  /** Many different devices used this address lately, so it says little about who it was. */
  readonly addressShared?: boolean;
  readonly browser?: string;
  readonly changes?: readonly string[];
  readonly customerDetails?: number;
  readonly customerRecords?: number;
  readonly databaseApplication?: string;
  readonly databaseRole?: string;
  readonly deviceId?: string;
  /** Sessions the same request ended, as every password replacement does. */
  readonly endedSessions?: number;
  readonly exportKey?: string;
  readonly initiatorId?: string;
  readonly machine?: boolean;
  readonly platform?: string;
  readonly principalId?: string;
  readonly refusals?: readonly string[];
  readonly signedInAfter?: boolean;
  readonly usualCustomerDetails?: number;
  readonly usualCustomerRecords?: number;
}

export interface SecurityFinding {
  readonly accountId: string | null;
  /** Every account the events touch; null stands for one that is unknown. Quiet accounts are judged by it. */
  readonly concerns: readonly (string | null)[];
  readonly details: SecurityAlertDetails;
  readonly eventCount: number;
  readonly firstAt: number;
  /** What one e-mail is about: findings of one incident travel together. */
  readonly incident: string;
  readonly lastAt: number;
  /** Judged against a history that is still too short. Recorded, never sent. */
  readonly learning: boolean;
  /** Only about accounts configured as quiet, and not critical. Recorded, never sent. */
  readonly quiet: boolean;
  readonly rule: SecurityAlertRule;
  /** The session whose sign-in tells from where, when the finding itself does not. */
  readonly sessionId: string | null;
  readonly severity: SecurityAlertSeverity;
  readonly subject: string;
}

const HOUR = Duration.toMillis('1 hour');
const ONCE = Duration.toMillis('3650 days');
/**
 * How long after its last event an alert still covers the same subject. One that names a single event, device or day in
 * its subject is raised once; the others are raised again after a quiet period.
 */
const COVERED_MILLIS = {
  'audit-evidence-lost': HOUR,
  'auth-table-truncated': ONCE,
  'credential-change': ONCE,
  'credential-change-outside-app': HOUR,
  'failed-sign-ins-account': HOUR,
  'failed-sign-ins-source': HOUR,
  'new-device': ONCE,
  'personal-data-export': 24 * HOUR,
  'refused-access-burst': 24 * HOUR,
  'session-moved': ONCE,
  'sessions-ended-in-bulk': HOUR,
  'unusual-customer-reads': ONCE,
} satisfies Record<SecurityAlertRule, number>;
export const coveredMillis = (rule: SecurityAlertRule): number => COVERED_MILLIS[rule];
