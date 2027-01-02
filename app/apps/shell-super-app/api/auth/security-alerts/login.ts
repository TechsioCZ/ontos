import type { DatabaseIdentity, DatabaseRoleGrants } from '@app/core-runtime';

/**
 * The security alert worker's own login. It is optional and therefore in no application enrolment: nothing a release
 * needs may depend on it. `scripts/postgres/security-alert-login.mts` creates it once alerts are configured.
 */
export const SECURITY_ALERT_IDENTITY: DatabaseIdentity = {
  cloudflareHyperdrive: null,
  gatewayScopeAudiences: [],
  handlesBearerAssertions: false,
  id: 'security_alert_worker',
  ownerModuleKey: null,
  registersGatewayScopeGrants: false,
  role: 'security_alert_worker',
  runsActions: false,
  scopeAuthority: 'none',
  urlKey: 'SECURITY_ALERT_DATABASE_PASSWORD',
};

/**
 * It reads who did what from where, across Tenants, and writes only its own alerts. The routines of migration
 * `security-alerts` hand it single facts about data access, never a payload, a result, a reply or the raw evidence;
 * no Core table, grant or policy names it. `ontos_runtime` gets none of these rights.
 */
export const SECURITY_ALERT_GRANTS: DatabaseRoleGrants = {
  acceptedFindings: [],
  routines: [
    'auth.security_alert_reads(timestamptz,timestamptz,text[],uuid[])',
    'auth.security_alert_session_clients(timestamptz,timestamptz)',
    'auth.security_alert_known_export(uuid,uuid,text,timestamptz,integer)',
  ],
  schemas: ['auth'],
  sequences: [],
  tables: [
    {
      columns: {
        select: [
          'id',
          'occurred_at',
          'kind',
          'failure_code',
          'subject_digest',
          'user_id',
          'session_id',
          'initiator_user_id',
          'database_role',
          'database_application',
          'request_evidence',
        ],
      },
      privileges: ['select'],
      reason: 'The alert rules compare sign-ins, refusals, ended sessions and password changes',
      table: 'auth.staff_security_events',
    },
    {
      columns: { select: ['id', 'email'] },
      privileges: ['select'],
      reason: 'An alert e-mail names the staff account it is about',
      table: 'auth.user',
    },
    {
      columns: {
        update: [
          'claimed_at',
          'delivery_attempts',
          'delivery_id',
          'delivery_kind',
          'delivery_state',
          'event_count',
          'last_event_at',
          'retry_at',
          'sent_at',
        ],
      },
      privileges: ['select', 'insert', 'update'],
      reason: 'The worker records the alerts it raises and the delivery of their e-mail; it never deletes one',
      table: 'auth.security_alerts',
    },
  ],
};
