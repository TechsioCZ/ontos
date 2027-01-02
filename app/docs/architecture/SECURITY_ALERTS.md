# Security Alerts

OntOS e-mails one configured person when something looks like a stolen account or a data leak. Nobody else receives these alerts. OntOS never blocks an account or ends a session because of one.

The evidence comes from [who asked, and from where](./DATA_ACCESS.md#who-asked-and-from-where). The code is in `apps/shell-super-app/api/auth/security-alerts/`.

## Where it runs

`scripts/zerops/security-alerts.mts` runs inside the Outbox Worker host, which serves no public request. Every two minutes it reads the evidence since its last run, and ten minutes more, because a transaction can commit its events late. It records what looks wrong in `auth.security_alerts` and sends what is due.

It connects as its own login, `security_alert_worker`, and never as another. That login reads listed columns of the sign-in trail, writes only its alerts, and learns about data access through three `auth.security_alert_*` functions that return single facts. It cannot read a password, a session token, a read payload, an Action reply or the raw evidence of a read. `ontos_runtime` gets no right on the alerts or these functions, so a compromised application can neither see what is suspected nor silence it. The rights are in `security-alerts/login.ts`.

Rules are evaluated from stored evidence rather than signalled while it is written. Direct SQL never passes the application, comparisons need history, and the same rules can then be replayed over the past.

## A release never waits for the alerts

The login is optional and in no application enrolment, role manifest or `zerops.yaml` variable. No migration, grant or policy of Core names it. The migrator prepares it last of all roles (`scripts/postgres/security-alert-login.mts`), and that step cannot fail the release:

| Alerts | Login                             | Migrator and release                                                                   | Worker                                  |
| ------ | --------------------------------- | -------------------------------------------------------------------------------------- | --------------------------------------- |
| off    | missing or present                | Succeed; one line says that the alerts are off. The login is not looked at             | Says `off`; the host runs               |
| on     | missing, no password configured   | Succeed; `ERROR: ALERTS ARE ON BUT STAY OFF`                                           | `ERROR: ALERTS STAY OFF`; the host runs |
| on     | password configured               | Succeed; creates the login or repairs its password and exact rights                    | Runs                                    |
| on     | present, but its rights are wrong | Succeed; `ERROR: ALERTS ARE ON BUT STAY OFF`; the login is closed until it is repaired | Reports once an hour that it cannot run |

The delivery steps that create the mandatory logins (`ops/zerops-stable/stage-logins.mjs`, `ops/zerops-dev/login-roles.mjs`) do not know this login and ignore it.

## Rules

Each limit is `ONTOS_SECURITY_ALERT_<NAME>`. `ONTOS_SECURITY_ALERT_DISABLED_RULES` takes a comma-separated list of rule IDs.

| Rule ID                         | Severity        | Raised when                                                                                                                                                                        | Limits and defaults                                                                    | Why this limit                                                                                                                                              |
| ------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credential-change`             | medium / high   | A password was created, changed or removed through the application or a named operator tool; high from a device that first appeared within a day                                   | `CREDENTIAL_CHANGES` 1                                                                 | It is rare and takes over an account                                                                                                                        |
| `credential-change-outside-app` | critical        | The same under a login other than `ontos_runtime`, or without a request                                                                                                            | `CREDENTIAL_CHANGES` 1                                                                 | The application never does it                                                                                                                               |
| `sessions-ended-in-bulk`        | high / critical | 10 minutes hold this many ended sessions, of this many accounts, by one initiator; fewer are enough outside the application, which is critical                                     | `ENDED_SESSIONS` 25, `ENDED_SESSION_ACCOUNTS` 2, `ENDED_SESSIONS_OUTSIDE_APP` 5        | A password reset ends every session of one account; that alone is normal                                                                                    |
| `auth-table-truncated`          | critical        | `TRUNCATE` of sessions or accounts                                                                                                                                                 | `TRUNCATIONS` 1                                                                        | The application never does it                                                                                                                               |
| `new-device`                    | medium / high   | A sign-in from a device the account never used; high when its browser and system are new too                                                                                       | `LEARNING_DAYS` 14, `AUTOMATED_SIGN_INS` 3                                             | Two weeks cover most people's devices; an account with three earlier headless browsers is test automation                                                   |
| `session-moved`                 | high            | One session acted from a second device, or from another browser and another system                                                                                                 | None                                                                                   | A session belongs to one browser                                                                                                                            |
| `failed-sign-ins-account`       | medium / high   | This many failures for one account in the window; high when a sign-in then succeeds                                                                                                | `FAILED_SIGN_INS` 10, `FAILURE_WINDOW_MINUTES` 15                                      | The throttle allows five a minute, so a person who mistypes stays below it                                                                                  |
| `failed-sign-ins-source`        | high            | One device, or one browser build behind one address, failed for this many accounts in the window                                                                                   | `FAILED_ACCOUNTS_PER_SOURCE` 5                                                         | People use one or two accounts                                                                                                                              |
| `refused-access-burst`          | medium / high   | One source was refused this often in the window for an unknown, withdrawn, expired or malformed API key, or for a dead session; high when too many sources came to sample each     | `REFUSED_KEYS` 20, `REFUSED_SESSIONS` 1000, `FAILURE_WINDOW_MINUTES` 15                | A misconfigured client tries a few times; an open tab keeps asking with its dead session, so sessions need far more. Many sources: ten times `REFUSED_KEYS` |
| `personal-data-export`          | medium / high   | A person exported personal data or downloaded many stored files in a day, or a machine ran an export it did not run in the history; medium when the person ran the same one before | `EXPORTED_RECORDS` 1, `DOWNLOADED_FILES` 20, `HISTORY_DAYS` 30                         | Exported data leaves OntOS; a machine's schedule and opening single documents are normal                                                                    |
| `unusual-customer-reads`        | high            | One session read this many customer records or details in one day, and this many times the most the account read in any session and day before                                     | `CUSTOMER_RECORDS` 1000, `CUSTOMER_DETAILS` 100, `HISTORY_FACTOR` 3, `HISTORY_DAYS` 30 | Paging through a list is normal; three times one's own maximum is not. Below five known days: three times the limit                                         |
| `audit-evidence-lost`           | high            | A sign-in or sign-out could not be recorded. The application marks the trail (`audit_evidence_lost`) once it can write again                                                       | `LOST_EVIDENCE` 1                                                                      | Misuse could hide in the gap                                                                                                                                |

What the rules respect:

- Both versions of the evidence are read. Each `access_refused` row is a sample: it counts for itself and its `suppressedCount`. Refusals of OAuth, MCP and gateway assertions are normal negotiation and are not counted, nor are `api_key_refused` and `api_key_unauthorized`, whose key is known.
- A password replacement ends the sessions of its account in the same request. That is one alert, `credential-change`, with the number of sessions. Event kinds that no rule knows raise nothing.
- A sign-in refused because its password was replaced meanwhile is stored as `sign_in_failed` and counts like a wrong password.
- An address alone never raises or clears an alert, because many unrelated visitors can share it. The e-mail mentions it when `SHARED_ADDRESS_DEVICES` (5) devices used it in `HISTORY_DAYS`.
- A missing device ID is not a new device. Only a browser and system the account never used count then.
- A browser update changes only the version, which is ignored. A phone that asks for the desktop view changes only the system, which is not enough for `session-moved`.
- An account learns its first device without an alert. `new-device`, `unusual-customer-reads` and a machine's first export are only recorded during the first `LEARNING_DAYS` after the trail began to name devices. The other rules need no history and work from the first day.

## Delivery

- One account has one e-mail a day about things to check (medium). More of them wait until the next day in Prague. Something more severe is sent at once. A second serious one waits `FOLLOW_UP` (2 hours), a second critical one a quarter of it.
- Alerts raised within `SETTLE` (2 minutes) share one e-mail, and what only needs checking goes out together for all accounts.
- `QUIET_ACCOUNTS` lists user IDs, such as test accounts. Alerts that concern only them are recorded as `quiet` and not sent, unless they are critical.
- At most `EMAILS_PER_HOUR` (6) leave in an hour, a third of them kept for critical incidents. One summary an hour lists what was set aside.
- Delivery is at least once. An e-mail is claimed before it is sent and confirmed after. A failed or interrupted one is sent again after 5 minutes, then ever later up to an hour, under the same idempotency key.
- After a restart the first run reads back `RESTART_LOOKBACK` (24 hours). Alerts already recorded are not raised again. Events of a longer outage need the dry run.
- Without `ONTOS_SECURITY_ALERT_RECIPIENT`, or with anything but one address in it, alerts are recorded as `not_configured` and never sent later.

The e-mail is short plain Czech for a reader who is no technician: what happened, which account, when, from where and what to do. It has no links, customer data, rule names or raw evidence. It mentions that an address is probably shared only when it is.

## Switching it on

1. Set three values on the `app` service, the first two as sensitive secrets: `SECURITY_ALERT_DATABASE_PASSWORD` (a new random value), `ONTOS_SECURITY_ALERT_RECIPIENT` and `ONTOS_SECURITY_ALERTS_ENABLED=true`. Leave them out of `zerops.yaml`.
2. Restart the service or release. The migrator creates the login. To change its password, change the secret and restart.
3. Without a recipient the worker only records, so steps 1 and 2 can be done first and the limits tuned on real history. In the container:

   ```sh
   mise exec -- pnpm security-alerts:replay --from 2027-01-01T00:00:00Z --to 2027-01-08T00:00:00Z
   ```

   The dry run uses the live rules, and writes and sends nothing. Its output names staff accounts and addresses, so keep it private.

## Known gaps

- A thief who copies the victim's whole browser profile has the same device ID.
- A second change of one password on the same day, from a known device, waits for the next day's e-mail.
- Losses of evidence are reported only after the database works again. If the process stops first, only its error log remains. While the database is down, no alert can be raised.
- Evidence does not name the accounts of API keys and connected systems, so their e-mail names none; the dry run shows the principal ID.
- Reads through OntOS Search and the shop back office (`demo.merchandise`) are not counted as customer records.
