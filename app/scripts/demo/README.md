# Sales demo: local stack

Local only. Nothing here deploys. Run everything from `app/`.

## Start / stop

```sh
mise run demo:up                     # cold start or restart
mise run demo:verify                 # check the live composition, tenant installation, and baseline records
mise run demo:down                   # stop the servers; containers keep running
mise run demo:down -- --containers    # also stop the containers
```

Install the pinned dependencies with `mise run deps` and start your Docker engine. The scripts use your
current Docker context, or `DOCKER_CONTEXT` / `DOCKER_HOST` if you set one. Use a local Docker engine:
Postgres and SpiceDB must be reachable over loopback.

`mise run demo:up` sets up the local database and services:

1. Creates `app/.env` from `.env.example` if it is missing, with random auth secrets and database URLs
   pointing at `siampark_demo`. It prepares local SpiceDB TLS and validates reset settings before
   starting Docker or changing the database.
2. Starts a separate Docker Compose project with Postgres, SpiceDB and two Mailpit instances. The
   Postgres volume is `ontos_demo_postgres_data`; stopping the stack keeps the volume.
3. Migrates the database, initializes the local account and Core context, and restores the Nájempark
   baseline. Schema migrations use the admin login; Auth and scoped Core operations use the runtime login.
4. Builds and starts the Shell and all verticals in the reference topology, then publishes their composition. API-only
   verticals such as `commerce-customer-context` contribute their backend contract, not a frontend manifest.
5. Seeds Sales fixtures against the running composition, verifies the database, and installs the published
   modules in the Sales demo tenant. It starts the worker and e-mail dispatcher and configures portal access
   for the standalone ŠroubShop storefront.
6. Creates two additional local tenants, **Modrá dílna** and **Studio Papírovka**. Each has one company,
   an owner, a task-only reader, and 24 example tasks. Missing tasks are added; existing tasks keep their edits.
7. Adds the business and commerce fixtures after the storefront is ready, including the two
   Nájempark buildings and eight units. If one of these fixtures fails, Mise exits nonzero and
   leaves the servers running so you can inspect the failing owner.

Sign in at <http://localhost:3020/cs>. Use `management@najempark.demo` for the rental demo,
`obchod@demo.ontos` for Sales CRM, `operator@local-demo.example` to exercise the installed verticals across
the Sales demo companies, or `owner@local-demo-dilna.example` and
`reader@local-demo-studio.example` to explore a separate tenant. Both new tenants have `owner@` and
`reader@` accounts. The default local demo password is `password1234`.

The standalone storefront still uses the original ŠroubShop merchandise data. In the Shell, select
Šroubárna Vysočina and open **Katalog** for the separate native commerce examples. These include six
`LOCAL-*` SKUs, a Czech market and storefront registration, a 14-day term, and a wholesale price group.
The commerce fixtures do not submit real payments, send verification mail, or run a Symmy sync.

Commerce Order is installed, but this seed does not commit an order. The storefront's example orders
belong to Merchandise. A native Commerce Order needs a buyer-approved cart, a quotation, and tax
evidence. Availability computes a decision from a buyer context and current owner records; opening
stock alone does not count as an Availability decision. Inventory has example stock positions, but the
local worker has no physical-stock backend. The seed does not invent on-hand quantities.
Assortment is installed, but the owner rejects ordinary rule creation because it cannot establish
current authorization. The fixture run leaves its rules empty rather than bypassing that check.

Order-customer conversion and agent operator assignment are separate operator commands. Startup does not
change customer bindings or operator assignments through those commands.

`mise run demo:up` does not replace existing database URLs. If your `.env` points to the regular `ontos` database,
move it aside before starting the demo so Mise can create a demo-specific file. To check a demo
`.env` without changing the database, run `mise exec -- pnpm demo:reset --validate-only`. It names the
rejected setting without logging configured values.

On the shared sales-demo machine, only the orchestrator runs `mise run demo:up` and `mise run demo:down`; contributors commit
first and use `rebuild-one.sh <app>` instead. A module rebuild needs the served module list from a prior startup.

Every step and server writes a log to `app/.scratch/demo-logs/<name>.log` (gitignored). PIDs go in
`.scratch/demo-pids/` and build stamps in `.scratch/demo-build/`.

### Test the running demo

```sh
mise run demo:test:install           # install the pinned Chromium once
mise run demo:verify                 # check activation and the original demo records
mise run demo:test                   # exercise the already-running stack
mise run demo:test -- commerce.spec.ts  # run only the native commerce tests
```

The browser suite uses the local Shell, owner APIs, and ŠroubShop. It does not start alternate
servers or supply mocked responses. The infrastructure tests check each reference owner's API
readiness and declared frontend manifest. The business tests check seeded company and contact
records, activity history, opportunities, the Nájempark property and operations views, task
visibility by tenant and role, native Catalog and Pricing, the Czech market and storefront
registration, the native cart draft, Communications template drafts, and guest storefront shipping.

An optional test creates a **local** ŠroubShop order without payment, consumes one in-stock pack, and
checks the confirmation in test Mailpit. Run it with
`ONTOS_DEMO_ALLOW_STOREFRONT_ORDER=1 mise run demo:test -- storefront-order.spec.ts`.
This is a Merchandise order, not a native Commerce Order. The native cart check stops before buyer
approval. Communications template draft readback does not verify the Communications delivery worker.
Passing readiness checks do not imply that the unseeded owner features described above are functional.
E2E keeps failed traces under `apps/shell-super-app/test-results/demo`; treat them as local
artifacts because they can contain demo login requests.

### Options

| Variable                | Default                                             | Effect                                                                                                                                                                   |
| ----------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `DEMO_VERTICALS`        | All verticals in `topology/reference-topology.json` | Override the vertical IDs to build, serve, and compose, separated by spaces or commas. Omit the override to run the full business and commerce fixture set.              |
| `DEMO_REBUILD=1`        | off                                                 | Rebuilds every selected app.                                                                                                                                             |
| `DEMO_RESET`            | `1`                                                 | Set to `0` to keep existing data and skip the extra fixtures. The launcher still reconciles grants, AI profiles, and the storefront markets needed for the stack to run. |
| `DEMO_COMPOSITION_PORT` | `3041`                                              | Composition publisher port.                                                                                                                                              |

Example: `DEMO_VERTICALS="party-registry work-tasks finance-billing commerce-customer-context workforce tagging" mise run demo:up`.
The composition publisher reads the same list through `ONTOS_DEMO_VERTICALS`.

## Ports

| Port            | Service                                                                              |
| --------------- | ------------------------------------------------------------------------------------ |
| 3020            | Shell: http://localhost:3020/cs                                                      |
| 3041            | Development composition (`/active`).                                                 |
| 4125 / 4126     | CRM / facility operations                                                            |
| 4101            | commerce-customer-context (API only)                                                 |
| 4102            | party-registry                                                                       |
| 4117            | work-tasks                                                                           |
| 4118            | finance-billing                                                                      |
| 4114–4116, 4119 | Property Portfolio, Property Leasing, Legal Agreements, and CRM Activities           |
| 1025 / 8025     | Mailpit: SMTP (127.0.0.1 only) / web UI + API http://localhost:8025                  |
| 1026 / 8026     | Test Mailpit (reserved test domains only): SMTP / web UI + API http://localhost:8026 |
| 3096            | E-mail dispatcher: read-only delivery receipts (127.0.0.1)                           |
| 5433            | Postgres (`siampark_demo` database, admin `ontos_admin`)                             |
| 50051 / 8443    | SpiceDB gRPC / HTTP (TLS)                                                            |

## Real e-mail (SMTP, Mailpit)

Nothing is simulated: e-mails really go over SMTP. In the demo the SMTP server is Mailpit (container
`ontos-demo-mailpit`), which captures every message instead of delivering it; open http://localhost:8025.

V **Prodej → E-shopy → E-maily zákazníkům k objednávce** vyberte zprávy na kartě konkrétního e-shopu a uložte je.
Nastavení je uložené pod `storefrontAppId` ověřeným při přijetí objednávky, nikoli podle firmy nebo trhu.
AKROS a AKROS B2B mají každý vlastní výběr, oba začínají pouze přijetím objednávky. Případná platební oznámení
navíc vyžadují původní aktivaci `akros_payments_since`. Expedice, dokončení, storno a doklady AKROSu zůstávají v ABŘE.
ŠroubShop má původní výběr. Prázdný výběr vypíná všechny objednávkové zprávy. Změna nezapíná samotný transport.
Při zpracování fronty se vypnuté zprávy a objednávky bez ověřeného e-shopu trvale přeskočí, ani po zapnutí se nedopošlou.
Volba neovlivní přístupové zprávy, potvrzení odstoupení, interní oznámení ani samostatný test šablon.

What is sent, exactly once per event (after the database commit, by `scripts/demo/email-dispatcher/main.mts`):

- ŠroubShop e-shop orders (channel STOREFRONT): order received, then the status changes Zpracovává se
  (same label as staff app and storefront), Předáno dopravci (for Osobní odběr: „připravena k vyzvednutí“), Dokončená and Stornovaná.
  Only orders created after the dispatcher's first start (`demo_email.settings.enabled_since`) get e-mails, so
  old fixtures are never mailed. Customer e-mails carry no „(simulace)“ markers; their DEMO footer says that no
  goods are shipped.
- Payment reminders („Připravit upomínku“ → „Odeslat e-mailem“ in Faktury a finance) of every company that
  uses the finance module. Each reminder goes out in the name of the company that issued the invoice (header,
  subject, footer and sender: Nájempark → Nájempark, Obchodní firma → Obchodní firma).
- Nájempark agenda notifications (Provoz → Agenda) for people who switched on „Posílat upozornění i e-mailem“ in
  Nastavení upozornění: Přiřazeno vám and Po termínu always, Blíží se termín and Změna only when chosen. Only
  notifications created after e-mail was switched on, one e-mail per delivery batch, to the person's sign-in
  address; the notification centre shows „odesláno e-mailem“ per notification (receipts only for one's own).

No provider configured (`EMAIL_PROVIDER=none`): the dispatcher sends nothing and `GET /v1/provider` returns
`{"configured":false}`. The reminder dialog then says „Odeslání e-mailem není dostupné“, disables „Odeslat
e-mailem“ and offers only „Kopírovat text“ / „Stáhnout návrh“ (nothing is recorded); the agenda settings say
„E-mail není nastaven“. To show it: `EMAIL_PROVIDER=none scripts/demo/email-dispatcher/restart.sh`, then
`scripts/demo/email-dispatcher/restart.sh` again to switch e-mail back on.

Presentable demo inbox: whether a recipient is a test address is decided by its domain alone, never by words in the
address (`martin.testa@firma.cz` is a real customer). Recipients on reserved test domains (`example.com/.net/.org`,
`*.example`, `*.test`, `*.invalid`, `*.local`, `*.localhost` and the seeded `*.demo`, `demo.ontos`, `example.cz`,
`test.com`; see `recipients.ts`) go only to the test sink the environment configures (`EMAIL_TEST_SMTP_HOST` /
`EMAIL_TEST_SMTP_PORT`; the local demo sets the separate test Mailpit, container `ontos-demo-mailpit-test`, SMTP
127.0.0.1:1026, http://localhost:8026), never to the provider or the demo inbox on :8025. With no sink configured they
are not sent and the ledger records them SKIPPED (`undeliverable_recipient`); Portal Auth mail logs the same.
Test and proof scripts must use such an address (e.g. `qa@akros-e2e.test`) and check delivery on
`http://localhost:8026/api/v1/messages`. To clear leftovers from older runs:
`node --env-file=.env scripts/demo/email-dispatcher/tidy-inbox.mts` (dry run) and `… --apply` deletes from the demo
inbox only messages about removed (soft-deleted) ŠroubShop orders and messages to reserved test domains; the ledger
and the domain data stay untouched.

The dispatcher claims each e-mail in its own ledger `demo_email.deliveries` (primary key = dedupe key) before
sending. SMTP unreachable before any data was sent → `RETRY` with backoff (10 s, 20 s, 40 s, then every 60 s,
so it heals by itself when the server is back); still undelivered after 24 h → `FAILED` („Odeslání selhalo“).
A broken connection after the data → `UNKNOWN` and never resent. Staff UI and the ŠroubShop confirmation page show
„Odesláno e-mailem“ with the time the SMTP server accepted the message.

Who may read receipts (`GET /v1/deliveries`, never addresses or bodies):

- staff app (browser, `credentials: 'include'`): the dispatcher checks the OntOS session cookie with the shell
  (`EMAIL_DISPATCHER_SESSION_URL`) and returns only rows of the session's tenant and selected company; no
  session → 401;
- ŠroubShop and AKROS storefronts (server-side BFF `/api/ontos/order-emails`): the storefront names the company it
  sells for (`legalEntityId`, its `ONTOS_STOREFRONT_LEGAL_ENTITY_ID`), and the order number AND the e-mail the order
  was placed with (`recipient`) must both match, so other customers' orders cannot be enumerated.

Every `akros-order` read also answers `orderEmailsSince`: when that company's storefront order e-mails started, or
null when its orders get none (the dispatcher does not serve the company, or no e-mail provider is configured). Staff
see that on the order detail instead of „no e-mail sent yet“; the storefront shows it as a definite answer and stops
polling. Each failed or skipped receipt carries a `reason` category (`provider_rejected`, e.g. a sender domain the
provider refuses; `invalid_message`; `provider_unavailable`; `outcome_unknown`; `undeliverable_recipient`).

Storefront order e-mails start per company, never for orders it took before: the first dispatch that serves a company
records the instant in `demo_email.settings` (`storefront_orders_since:<legal entity>`), and only orders from then on
are e-mailed. ŠroubShop's starts at the ledger's `enabled_since`; the AKROS storefront's company at its first dispatch
after it is configured.

| Variable                                        | Default                                                  | Meaning                                                                                                                                                                                                |
| ----------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SMTP_HOST`                                     | `127.0.0.1`                                              | SMTP server                                                                                                                                                                                            |
| `SMTP_PORT`                                     | `1025`                                                   | SMTP port (Mailpit)                                                                                                                                                                                    |
| `SMTP_SECURE`                                   | `false`                                                  | `true` = implicit TLS (normally port 465). STARTTLS (587) is not supported.                                                                                                                            |
| `SMTP_USER` / `SMTP_PASSWORD`                   | –                                                        | AUTH PLAIN; only accepted together with `SMTP_SECURE=true`                                                                                                                                             |
| `SMTP_TIMEOUT_MS`                               | `10000`                                                  | Socket timeout per attempt                                                                                                                                                                             |
| `SMTP_FROM`                                     | –                                                        | Sender address for every company without its own variable below (the display name stays the company's, e.g. `Obchodní firma – účtárna <noreply@vase-domena.cz>`). Unset → the built-in demo addresses. |
| `AKROS_EMAIL_FROM`                              | `ŠroubShop e-shop <eshop@sroubarna.demo>`                | Sender of ŠroubShop order e-mails                                                                                                                                                                      |
| `SIAMPARK_EMAIL_FROM`                           | `Nájempark – finanční oddělení <finance@najempark.demo>` | Sender of Nájempark payment reminders                                                                                                                                                                  |
| `OBCHODNI_FIRMA_EMAIL_FROM`                     | `Obchodní firma – účtárna <ucetni@demo.ontos>`           | Sender of Obchodní firma payment reminders                                                                                                                                                             |
| `EMAIL_TEST_SMTP_HOST` / `EMAIL_TEST_SMTP_PORT` | Unset (local demo: `127.0.0.1` / `1026`)                 | Test sink for recipients on reserved test domains (second Mailpit); unset = such recipients are skipped, never sent                                                                                    |
| `EMAIL_PROVIDER`                                | `smtp`                                                   | `none` = no e-mail provider configured: nothing is sent, the UI offers only copy/download                                                                                                              |
| `SIAMPARK_AGENDA_EMAIL_FROM`                    | `Nájempark – upozornění <provoz@najempark.demo>`         | Sender of Nájempark agenda notifications                                                                                                                                                               |
| `ONTOS_PUBLIC_URL`                              | `http://localhost:3020`                                  | Links to the staff app in agenda e-mails                                                                                                                                                               |
| `EMAIL_DISPATCHER_SESSION_URL`                  | `http://127.0.0.1:3020/shell-super-app-api/auth/session` | Shell session check for staff receipt reads                                                                                                                                                            |
| `AKROS_STOREFRONT_PUBLIC_URL`                   | `http://localhost:3070`                                  | Link in ŠroubShop e-mails                                                                                                                                                                              |
| `AKROS_CUSTOMER_ORDER_EMAIL_STOREFRONT_URL`     | Unset (Zerops: `ONTOS_STOREFRONT_ORIGIN`)                | Link in AKROS storefront order e-mails. Set together with `ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID`, it enables them.                                                                                   |
| `ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID`        | Unset                                                    | Company the AKROS storefront sells for (Zerops DEV: app variable; STABLE: the storefront's, set by `materialize.mjs`)                                                                                  |
| `AKROS_CUSTOMER_ORDER_EMAIL_FROM`               | `AKROS e-shop <eshop@akros.demo>`                        | Sender of AKROS storefront order e-mails. Unset → `AKROS e-shop <the SMTP_FROM address>` when `SMTP_FROM` is set (as on Zerops), else the default.                                                     |
| `AKROS_WITHDRAWAL_COPY_TO`                      | Unset                                                    | Hidden BCC copy of the AKROS withdrawal confirmation, sent together with the customer receipt. Unset or blank sends only to the customer.                                                              |
| `EMAIL_DISPATCHER_PORT`                         | `3096`                                                   | Receipts API (127.0.0.1 only)                                                                                                                                                                          |
| `EMAIL_DISPATCHER_INTERVAL_MS`                  | `2000`                                                   | Poll interval                                                                                                                                                                                          |
| `EMAIL_DISPATCHER_ALLOWED_ORIGINS`              | `http://localhost:3020,http://127.0.0.1:3020`            | CORS origins of the staff app                                                                                                                                                                          |
| `EMAIL_DISPATCHER_URL`                          | `http://127.0.0.1:3096`                                  | Used server-side by the ŠroubShop storefront                                                                                                                                                           |

A real SMTP server is configuration only: put e.g. `SMTP_HOST=smtp.vase-domena.cz`, `SMTP_PORT=465`,
`SMTP_SECURE=true`, `SMTP_USER=…`, `SMTP_PASSWORD=…`, `SMTP_FROM=noreply@vase-domena.cz` (one verified sender
address for all companies) or the per-company `*_EMAIL_FROM` variables into `app/.env` and run
`scripts/demo/email-dispatcher/restart.sh`. Recipients then receive real e-mail.

Checks:

    curl -s http://127.0.0.1:3096/healthz
    curl -s 'http://127.0.0.1:3096/v1/deliveries?source=akros-order&subjectNumber=OBJ-2026-0026&recipient=zakaznik@example.cz'
    curl -s -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1:3096/v1/deliveries?source=akros-order&subjectNumber=OBJ-2026-0026'  # 401
    curl -s 'http://localhost:8025/api/v1/messages?limit=10'
    curl -s 'http://localhost:8025/api/v1/search?query=subject:%22OBJ-2026-0026%22'

Ledger: `select dedupe_key, status, sent_at from demo_email.deliveries order by created_at desc limit 20;`
Restart only e-mail: `scripts/demo/email-dispatcher/restart.sh` (log `.scratch/demo-logs/email-dispatcher.log`).

## Tenant themes

A tenant's look is Core data, not Shell code or CSS. `scripts/demo/tenant-themes.mts` holds the demo themes: AKROS's tenant
(`demoId('tenant', 'akros-playground')`) wears `akros`, the kit's AKROS brand in the calm admin look, and every other
tenant wears `business`, the kit's Business brand in the same look. The app host gives each active tenant that has no
theme of its own its demo theme on every boot (`scripts/demo/seed-tenant-themes.mts`, through Core's theme store and
the kit's brand validator); a tenant with a theme attached, or with its demo theme saved but detached, is left as it is.
`DATABASE_URL=… mise exec -- pnpm demo:seed:themes` runs the same step by hand. An open Shell picks up a new theme
within 15 seconds, without a reload.

## Portable rental data seeder

Run `mise exec -- pnpm demo:seed:rental` from `app/` against a running local or server deployment.
It uses authenticated public APIs and audited Actions, with the same permissions and validation as
the UI. It needs no database administrator connection, localhost-only fixture port, or private
composition URL. Remote targets require HTTPS.

The target Tenant and Legal Entity must already exist, the rental modules must be active in the
composition, and the operator account must have read/write access to Party Registry, property,
occupancy, agreements, opportunities and finance, plus Party identity review for a new demo customer.
Provision server accounts through the normal environment-specific operator workflow first. This
command does not create accounts, grant permissions, rename companies or bootstrap a server.
The development companies are `Obchodní firma` and `Nájempark`; server IDs may differ.

Example in Bash, using the IDs of the intended server company:

```bash
export ONTOS_DEMO_SEED_URL=https://demo.example.com
export ONTOS_DEMO_SEED_TENANT_ID='replace-with-tenant-uuid'
export ONTOS_DEMO_SEED_LEGAL_ENTITY_ID='replace-with-siampark-legal-entity-uuid'
export ONTOS_DEMO_SEED_EMAIL=operator@example.com
read -r -s -p 'Seeder password: ' ONTOS_DEMO_SEED_PASSWORD
export ONTOS_DEMO_SEED_PASSWORD

# Authentication, target selection and owner-read checks, no business writes:
mise exec -- pnpm demo:seed:rental

# Seed the selected company:
mise exec -- pnpm demo:seed:rental --apply

# Optionally add an explicitly labelled synthetic signature/document example:
mise exec -- pnpm demo:seed:rental --apply --demo-signature
unset ONTOS_DEMO_SEED_PASSWORD
```

Replace the UUID placeholders before running. Export the password through the server's secret
manager for unattended use. No configuration file or password is checked into source control.

The fixture contains Rezidence Parková at Parková 12 in Prague, active unit Byt A102, an active
`Ukázkový nájemce Nájempark` customer, a rent opportunity, a confirmed long-term lease for
2026-11-01 through 2027-10-31, its draft contract, and a draft invoice for November rent of
12,500.25 CZK excluding 21% VAT. It does not confirm invoices or contact an accounting/signature
provider. `--demo-signature` records a `demo://` reference and a clearly labelled DEMO signer and
filename. No signed PDF exists or is uploaded by this command.

Repeated runs reuse matching records and preserve their IDs. Keys are property code, unit code
within the property, exact synthetic customer name, opportunity title, lease unit/period, contract
lease reference and invoice document number or matching rental line. Colliding identities, mismatching
rental amounts, references or incompatible lifecycle states stop the run instead of being overwritten.
Other existing metadata is retained. Each write uses the revision of the inspected snapshot;
conflicts and uncertain responses are not automatically retried. Earlier completed steps remain and
the command can be rerun after resolving the failure.

After creating a Party, its reference is stored with the exact server/Tenant/Legal Entity in
`.scratch/demo-seed/<target-hash>/customer.json`, with owner-only permissions. Keep that ignored
checkpoint when resuming an interrupted customer onboarding. If execution stops after Party
creation but before the checkpoint is durable, the next attempt may require identity review. It
refuses to create another Party when candidates exist. Do not copy a checkpoint to another target.

The earlier commercial dataset remains under `demo:reset:sales`, a destructive local-only reset.
Do not use that reset to populate a server. This portable command adds the rental sample without
resetting the commercial company or replacing existing company data.

## Accounts

Every account uses the password `password1234`. Sign in at http://localhost:3020/cs/login.

For administration across all five companies in **OntOS DEMO**, use `obchod@demo.ontos`.
It holds the explicit tenant superadministrator role and can switch between Obchodní firma,
Nájempark, Velkoobchod Hanák, Kavárna Doma and Šroubárna Vysočina s.r.o. (brand ŠroubShop). This does not grant access to other tenants.
The company-specific personas below keep their restricted roles.

| Login                       | Role                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `management@najempark.demo` | Management: reads all Nájempark modules                                                                       |
| `operations@najempark.demo` | Operations: can write in the Nájempark modules                                                                |
| `provoz@najempark.demo`     | Operations (second login): same rights as `operations@`                                                       |
| `finance@najempark.demo`    | Finance: can write in billing/finance                                                                         |
| `external@najempark.demo`   | External: ENTRUSTED CRM and pipeline records; operational facility reads and own personal-agenda updates only |
| `demo@test.com`             | Local Tenant from `local:initialize`. Holds every Action in its own Tenant only.                              |
| `admin@n1.ontos.demo`       | N1 demo (own tenant, `n1-demo-20261103`): company administrator of N1, signs in to the N1 e-shop admin.       |
| `catalog@n1.ontos.demo`     | N1 demo (own tenant): catalogue manager of N1.                                                                |

### Sales demo permissions

`scripts/demo/permissions.mts` holds the reviewed role matrix as canonical Authorization v2 source
(ADR-0030): who takes part in which company, and which declared capability each Role grants. It writes no
SpiceDB relationship; `scripts/demo/reset-permissions.mts` hands the reviewed Roles, Assignments, memberships
and workloads to `packages/core-runtime/scripts/bootstrap-development-context.mts`, which seeds them through
the canonical Core path and lets the one Core writer project them. It runs at the end of `mise run demo:up` and inside
`pnpm demo:reset:sales` (after `workforce`). Re-run it alone at any time with
`node --env-file=.env scripts/demo/reset-permissions.mts` (`--skip-bot` skips the API key). SpiceDB is
in-memory, so re-run it after a container restart. A Role that names a capability the pinned release does not
declare fails the seed with the exact key instead of silently granting less.

The storefront workloads match what the storefront BFFs call: both bind `commerce.storefront-client` (market
catalog, portal enrollment) and `demo.storefront-client` (merchandise records, media, guest orders), ŠroubShop's
also `work.storefront-client` (inquiry form). Each storefront binding is registered for the storefront's own
company (D6), exactly as `register-stage-workloads.mts` registers them on stage.

Once the Shell is running, the same operator command calls the restricted
`core.identity.configure-demo-companies` Action. It renames the fixed commercial demo company to
Obchodní firma and ensures the separate Nájempark company and rental module states exist. This runs
at the end of the local launcher after grants have been installed; when the Shell is offline it is
deferred. Conflicting company identity or an Action denial fails setup. Existing business rows are
retained. Rental example data is added separately with `demo:seed:rental --apply`.

| Login / principal      | Role            | Write                                                 | Read only                                            |
| ---------------------- | --------------- | ----------------------------------------------------- | ---------------------------------------------------- |
| `obchod@demo.ontos`    | Vedoucí obchodu | everything, plus identity admin (creates the bot key) |                                                      |
| `obchodnik@demo.ontos` | Obchodník       | customers, tagging, opportunities, tasks              | employees, products, statistics, invoices, VAT rates |
| `ucetni@demo.ontos`    | Účetní          | invoices, tasks, VAT rules and seller VAT regime      | customers, statistics                                |
| `sklad@demo.ontos`     | Skladník        | products, tasks                                       | VAT rates                                            |
| `agent-bot` (API key)  | service         | none; no reviewed workload binding                    | none on human declaration carriers                   |

Customer writers (`obchod`, `obchodnik`) receive the reviewed Party capability cells, including
`party.registry.duplicate-candidate.resolve-create`. These do not include the dedicated
`party.registry.crm-client-party.create` permission. The customer form still follows the owner's
duplicate-review lifecycle when creation is ambiguous.

Owner command guards and field groups can narrow an admitted Action further. An API key is not a
human Role: a service principal cannot enter a declaration-only Action, even if it has profile metadata.

The bot's managed API key is issued through `/auth/identity/api-keys/managed` as `obchod@demo.ontos`. It is
written with `ONTOS_SHELL_URL`, `ONTOS_COMPOSITION_REVISION` and `ONTOS_LEGAL_ENTITY_ID` to the gitignored
`app/.env.demo.local` for the demo bot scripts. A re-run keeps a key that still works.

The Better Auth apiKey plugin stores a limit of 10 verifications per 24 h on every key it creates. Every agent call
redeems the key for a new single-use gateway assertion, so `reset-permissions.mts` turns that limit off for the
`agent-bot` keys (`auth.apikey.rate_limit_enabled = false`). Without it the agent gets `429
GatewayRateLimitedProblem` after ten calls.

### Reviewed roles of the three role accounts on stage

`pnpm demo:stage:reviewed-people` gives Obchodník, Účetní and Skladník their reviewed roles in Obchodní
firma (`…0020`) through the Shell's own administration endpoints, signed in as the tenant owner. It creates the
four roles empty, previews and saves their reviewed cells, admits the three people to the company, and assigns
`sales`, `accounting`, `warehouse` there and `demo-shell-routing` in the tenant. Nájempark and every other
person, role and company are out of its reach; `scripts/demo/reviewed-people-plan.mts` holds those constants
and every decision.

A role holds only cells a person reviewed: `scripts/demo/reviewed-people-cells.mts` pins each role's cells as
`<capability> <mode> <selector>`, and a role gets the pinned cells its role policy still produces. Plan mode prints
two kinds of review diagnostics, and neither is ever sent. `unreviewed`: the policy produces a cell nobody
reviewed, typically a capability the release declared later in a module the role reaches. `withdrawn`: a pinned
cell the policy or release no longer produces. Only a capability reached through module access is withdrawn this
way; a key a role names in `capabilityKeys`, or a `capabilityModes` or `capabilitySelectors` override, that the
release no longer accepts still fails the whole plan. To grant a newly declared capability, review it, add its
slot to the role in `reviewed-people-cells.mts`, and add its key to `NEW_IN_THIS_REVIEW` if stage roles saved
earlier should gain it.

```bash
printf %s "$OWNER_PASSWORD" | pnpm demo:stage:reviewed-people \
  --shell-url https://ontos-stage.web-revolution.cz --email <tenant owner> --password-stdin   # --plan, reads only
… --apply                    # one write at a time, re-reading stage after each answer
… --plan --rollback          # print the rollback; --rollback sends it
… --apply --generation 2     # re-apply after a rollback with fresh admission and assignment ids
```

- The password is read only from a pipe on stdin, never from argv, env or a terminal, and never printed.
- Plan mode lists every request body, the byte size of each role save, and the admin-kind cells of each role by
  name for sign-off. The dangerous-cell confirmations are computed from the release (the same rule Core uses),
  compared with the stage release and with the server's preview, never echoed back unseen.
- It stops at the first refusal and is safe to re-run. A role that already holds other cells, a managed role
  held by anyone else, or a used-up generation halts it before any write.
- A role saved earlier that holds only plain reviewed cells is extended, never rewritten, and only with the cells
  that are new in this review (`NEW_IN_THIS_REVIEW` in `reviewed-people-plan.mts`, today the VAT reads: the
  accountant's four `commerce.tax` reads and Finance's three VAT reads).
  The plan prints `adds to the saved role <key> (new in this review):` with every added cell
  (`+ <capability> <mode> <selector>`), each dangerous effect (`!`) and admin-kind cell, and the Shell's preview must
  add exactly those cells. A reviewed cell a person removed from the role is never given back.

VAT rights (`commerce.tax`), named key by key in `permissions.mts`: Účetní only reads Tax, the four reads the DPH
page makes as the signed-in person (`tax-rule-set.read`, `seller-vat-regime.read-at-instant` and the two history
reads), plus Finance's VAT page, navigation and VAT choices reads. No preset role but full access holds a Tax write:
a rate or a regime declaration changes what every sale costs, so people with full access (which follows the
catalogue) or a role an owner edits in the role editor manage them. Obchodník, Skladník and the e-shop administrators
hold no Tax right: Merchandise and Finance read the rates through their own module calls, which Tax admits for the
person they act for without a Tax right of that person. The DPH page's navigation and page reads
(`dphPageKeys`) go only to roles that can open the page (Účetní, and the tenant owner through full access): a role
reading Finance without Tax reads (Obchodník, the rental roles) keeps only Finance's VAT choices read, which the invoice
and price forms need. Order-tax finalization (a commerce-order service call) and the
regime import (a migration tool) are in no human role. The Novinky review cannot place these rights: it only suggests
a new capability to roles that already hold the same editor group, and these roles held no tax capability.

- Exits: 0 done, 2 usage, 3 not the tenant owner, 4 validation halt, 5 HTTP refusal or unexpected answer.

### CRM and e-shop companies (demo v2)

The same step creates **Velkoobchod Hanák s.r.o.** (`…0022`, CRM) and **Kavárna Doma s.r.o.** (`…0023`,
e-shop) and their personas. Each persona is a member of its own company only, so the company switcher shows
exactly one company and a switch to any other company answers 403.

| Login                    | Name            | Company | Role            | Access                                                                                                    |
| ------------------------ | --------------- | ------- | --------------- | --------------------------------------------------------------------------------------------------------- |
| `spravce@hanak.demo`     | Karel Hanák     | Hanák   | Správce         | CRM ALL records, command writes and owner assignment; customers, tasks, employees, company identity admin |
| `vedouci@hanak.demo`     | Lucie Dvořáková | Hanák   | Vedoucí obchodu | CRM ALL records, command writes and owner assignment; tasks, employees; customers read                    |
| `obchodnik.a@hanak.demo` | Jan Novák       | Hanák   | Obchodník A     | CRM ASSIGNED records and command writes, no owner assignment; tasks; employees read                       |
| `obchodnik.b@hanak.demo` | Petra Svobodová | Hanák   | Obchodník B     | same as A                                                                                                 |
| `eshop@kavarna.demo`     | Tereza Malá     | Kavárna | Správce e-shopu | products, orders, customers, tasks, employees                                                             |
| `expedice@kavarna.demo`  | Ondřej Kříž     | Kavárna | Expedice        | merchandise only (orders, products)                                                                       |
| `kavarna-storefront`     | service         | Kavárna | Storefront BFF  | workloads `commerce.storefront-client`, `demo.storefront-client`, registered for Kavárna (managed key)    |

The storefront key lands in `app/.env.demo.local` as `ONTOS_STOREFRONT_API_KEY` (with
`ONTOS_STOREFRONT_PRINCIPAL_ID` and `ONTOS_STOREFRONT_LEGAL_ENTITY_ID`); it is verified against a
`merchandise` gateway assertion in company 0023 and runs without the Better Auth rate limit. The Nájempark
accounts (`management@najempark.demo`, `operations@najempark.demo`, `finance@najempark.demo`,
`external@najempark.demo`, `provoz@najempark.demo`) also get their roles in the
Nájempark company 0021 (`siamparkRentalPersonas`).

### AKROS staff on stage

The AKROS tenant (`bceaa540…`, company AKROS `c0c78a3e…`) has its own logins. They and their passwords come from the
operator stage accounts file (ADR-0028), never from this repository; the playground logins are named in
`akros-playground-copy.mts` (`akrosPlaygroundAccounts`). `akros-staff-scope.mts` keeps the roles of the two
`*.demo` staff logins to the reviewed lists in `REVIEWED_ROLE_CONTENTS`; the owner edits the roles in Správa
oprávnění › Role.

| Login                       | Role                                                             | Can do                                                                                                     |
| --------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `admin@akros.playground`    | Tenant owner (Plný přístup)                                      | everything, including roles and people                                                                     |
| `eshop@akros.playground`    | Access administrator, Plný přístup bez obnovy ukázkových dat     | the whole catalogue (Nový produkt, product edits, Kategorie e-shopu, Příjem zboží), orders, e-shops, roles |
| `eshop@akros.demo`          | Správce e-shopu, Směrování modulů, AKROS E-shopy registry reader | customers, orders, products and their edits, ERP products, e-shops, tasks, employees, tags, contacts       |
| `expedice@akros.demo`       | Expedice, Směrování modulů                                       | orders and their status, products and stock read only, stock movements (Příjem, Výdej, Korekce)            |
| `expedice@akros.playground` | Expedice                                                         | same as `expedice@akros.demo`                                                                              |

Two people can work on the catalogue at once: `eshop@akros.demo` and `eshop@akros.playground` both edit products.
Expedice never edits a product, price, image or market. Správa oprávnění shows only the pages the gate lets a person
open, so the two staff logins without access administration do not see it.

#### Demo reset and DEMO order cleanup on stage

„Obnovit ukázková data“ (ŠroubShop, company 0024 only) and „Odstranit DEMO objednávku“ both need
`demo.merchandise.demo.cleanup`. On stage only the tenant owners hold it, through „Plný přístup“: `obchod@demo.ontos`,
`admin@akros.playground` and `admin@n1.ontos.demo`. The shop operators `eshop@sroubarna.demo` (in Šroubárna) and
`eshop@akros.playground` (in AKROS) hold the company role „Plný přístup bez obnovy ukázkových dat“ instead of the
„Plný přístup“ the stage accounts file gave them: every cell of „Plný přístup“ except that capability, so the button
is absent and the Action answers 403. Unlike „Plný přístup“, that role does not follow a release by itself: a new
release lists its new capabilities under Novinky v oprávněních, and the owner adds those the operators need to the role
in Správa oprávnění › Role.

### Nájempark CRM: entrusted contacts (S00)

`pnpm demo:seed:crm` (`scripts/demo/seed-crm-demo.mts --apply`, which the local stack runs after a reset) creates
the Nájempark (0021) CRM data through the CRM's own Action as Vedení, only what Nájempark does not hold yet: six
prospective tenants, three entrusted by Vedení to `external@najempark.demo` (Martin Krejčí), with contacts,
calls/meetings and planned contacts. The same run creates Velkoobchod Hanák's CRM, the commercial company's
Opportunities and the Nájempark baseline's Activities through their owners' Actions, so staff search finds each record
as it is committed; no seed writes these owners' tables directly. Management has `demo.crm.api-records.read` with selector `all`,
`demo.crm.apply-command.write` and the `demo.crm.client-owner.assign` field-write group. The external
persona has `demo.crm.api-records.read` with selector `entrusted`, no CRM writes or owner assignment.
Pipeline reads use the same ENTRUSTED restriction through `demo.sales-pipeline.api-records.read`, with no
pipeline search or writes. Finance, agreements and occupancy stay closed. The reviewed narrowing is source
intent, not proof of a deployed owner transport. To reconcile an approved local fixture, re-run
`node scripts/demo/local-repair.mts` after a change. In Nájempark the sidebar shows only Klienti, K oslovení and
Návštěvy of CRM.

CRM Party intake is a separate service bound only to `demo.crm.party-intake`. Its CRM carriers are the
slim `demo.crm.api.pending-client-intake` Read and `demo.crm.intake-client-party` Action. Party accepts
delegation only from the composed `crm` caller with that bound workload; the generic Party Create caller
is unchanged. The dedicated `party.registry.api.crm-client-intake-review` Read returns only an outcome
and revision. Generic duplicate-detail and its identity-review fields have no new workload delegation;
missing evidence fails closed. Both Party purpose carriers declare `accessActor.subject: 'workload'`,
caller `crm` and `subjectWorkloads: ['demo.crm.party-intake']`, with no human declaration, workload
marker or field groups. They contribute no human catalog entries or full-owner cells. The workload key
belongs to producer module `demo.crm`; topology app ID `crm` is the caller, not a renamed workload
namespace. No human Role or broad CRM/Party data grant belongs to this service. Nobody registers or keys it
by hand: `mise run demo:up` runs the platform's release step (`release-internal-workloads.mts`) right after the
permissions, which registers the workload once per company of the tenant, and module credential provisioning
then issues, hands over on CRM's credential channel, rotates and retires each company's key beside CRM's
module key (`MODULE_INTERNAL_WORKLOADS`). The bootstrap owner's
full-access compiler remains unchanged. Owner native negative proofs and final catalog publication
are still required before claiming activation.

### Proofs

`node scripts/demo/prove-sales-demo.mts` checks requirements 5, 7d and 10 over HTTP against the running stack:
sign-in as the demo users, the bot through its API key, PASS/FAIL per check, exit code 1 on any failure. It writes
demo data on every run: one open opportunity goes to WON (and gets a draft invoice), its product gets a +10 % price,
and the bot creates one task. Agents use the Shell MCP endpoint `http://localhost:3020/mcp` (OAuth); its end-to-end proof is `node scripts/demo/prove-mcp-oauth.mts`.

Pages: `/cs/ukoly` (Úkoly) and `/cs/finance` (Faktury a finance). The business
date is 2026-10-05.

### Agent setup boundary

`ai-profiles.mts`, `replay-agent-profiles.mts` and `setup-agent-operators.mts` authenticate a real operator,
select each company through that session and preflight the native Action through the canonical gate.
Profile modules, write policies and operator labels are audited metadata, not authorization. Their results
explicitly report `authority: not-provisioned`; profile or oversight verification does not prove MCP readiness.
The profile replay preserves persisted display names, rejects conflicting administrator evidence and uses
deterministic native idempotency keys. Managed credentials stay in the native `IdentityLifecycle`;
`agent-api-keys.mts issue` displays a one-time secret only in an interactive terminal.

Full agent setup still needs Core-owned commands for agent role assignments and current connection consent.
The current People command planners reject Agent holders, and the canonical connection/consent tables have
no production writer. Do not fill this gap with profile flags, a human role for an agent, direct SQL or
SpiceDB operator edges. MCP authority must remain bounded by actual roles, current consent and owner limits.

### Operator acceptance tests

`pnpm test:operator` runs the rstest `operator` project. The workspace gates never run it, because each
test needs an environment CI does not provision; prepare that environment first:

- `scripts/integration/siampark-demo-http.test.mts` drives the running stack over HTTP at
  `http://localhost:3020`. Start the stack with `mise run demo:up` (or run `pnpm demo:reset` on a running
  stack) immediately before it: the test commits Nájempark changes and expects the reset golden fixture.
  Run it with `pnpm test:operator scripts/integration/siampark-demo-http.test.mts`.
  The old `agent-profile-replay.test.mts` is no longer shipped. The focused source tests are
  `scripts/tests/demo-agent-setup.test.mts`; they do not connect to a live database or authorization engine.

The people-model scratch proofs need the same scratch database and local SpiceDB, and also rewrite its schema:
`pnpm --filter @app/core-runtime test:operator` runs the company membership and agent profile, operator and status
lifecycles, and `pnpm --filter @app/shell-super-app test:operator` runs the person invitation lifecycle.

### Stage machine workloads and their companies

A storefront key runs a workload Action only while Core holds an active binding for the declared key (O73) and a
company registration naming the company it acts for (D6). `register-stage-workloads.mts` writes both through
Core's own writers, with the identifiers the stage bootstrap derives, so a re-run changes nothing. Its input is an
operator file outside the repository (ADR-0028):

```json
{
  "schemaVersion": 1,
  "tenants": [
    {
      "tenantId": "…",
      "ownerPrincipalId": "<current human owner>",
      "workloads": [
        {
          "principalId": "<service principal>",
          "workloadKey": "work.storefront-client",
          "legalEntityId": "<its company>"
        }
      ]
    }
  ]
}
```

Run it on the app host with only `DATABASE_URL` set: `--mode dry-run` prints every step (`writeBinding`,
`writeRegistration`) and a fingerprint; `--mode apply --reviewed-plan-sha256 <fingerprint>` writes exactly that plan;
`--mode verify` reads each one back through the gate's reader. It refuses keys the deployed catalog does not declare,
non-machine principals, inactive companies, an owner that is not the Tenant's current human owner, and a binding
already registered for another company. It writes no Role, grant, membership or key.

### Tenant-wide modules on stage: installed by every release

`stage-tenant-modules.mts` holds the manual list and the release rules. The manual list (`activate-market-stage.mts`):
the demo Tenant market catalogue, storefront registry, Projekty and `commerce.tax`; N1 Tasks and `commerce.tax`; the
AKROS playground `commerce.tax`. The release rules name a module and the modules that require it, never a Tenant:
today two rules: `commerce.tax` wherever `demo.merchandise` or `finance.billing` is active, and `commerce.content` wherever
`integration.symmy` is active (only the AKROS playground, so its blog reads Content after a deploy). The Tenants are
derived from Core's module states at every release, so any Tenant that sells or invoices gets Tax; the platform's own
tenant and the local development (`…0010`) and verification (`…0090`) Tenants have neither module and get nothing.
Adding a module to the manual list never makes a release install it.

Finance Billing and Merchandise also declare `installsWith: ['commerce.tax']` in their manifests: whoever installs
either of them later, through the module-state Action or a release, gets Tax in the same transaction.

Every release installs what its rules require and a Tenant lacks, with no person and no host shell: right after the
app host publishes the composition it runs `release-tenant-modules.mts` (Core:
`packages/core-runtime/src/install/release-tenant-modules.ts`). For each derived Tenant and module it installs a module that has no state yet (state and history written as `system`), leaves an
active one alone, and never touches a state a person set (inactive, suspended, …). It refuses a module the published
composition does not serve. Each Tenant that gained a module is then projected into SpiceDB under its platform
release actor, the same writer the delivery's access catalog publication uses, so the owner's "Plný přístup" rights
in the module are effective when the step logs `[release-modules] tenant … reconciled`. They do not wait for the
Outbox host. A failure is one loud `RELEASE MODULE INSTALLATION FAILED` line; the boot goes on.

### Tenant-wide module activation by hand

`activate-market-stage.mts` installs one module tenant-wide through Core's own
`core.modules.change-tenant-module-state` Action, signed in as a tenant-only operator (`ONTOS_AGENT_SETUP_EMAIL`,
`ONTOS_AGENT_SETUP_PASSWORD`; on the app host also the Shell's `BETTER_AUTH_*`,
`ULTRAMODERN_DEPLOYMENT_ENVIRONMENT=stage`, `ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL`). Each Tenant has an explicit
allowlist, the manual list above. The selling modules `commerce.tax` needs are part of the reviewed plan. It is
the reviewed manual path for exactly the pairs a release installs; it needs the app host, so routine installs leave
it to the release.

```bash
node scripts/demo/activate-market-stage.mts --module commerce.tax --plan "$WORK/plan.json"            # dry-run
node scripts/demo/activate-market-stage.mts --module commerce.tax --plan "$WORK/plan.json" --mode apply \
  --reviewed-plan-sha256 "$(sha256sum "$WORK/plan.json" | cut -d' ' -f1)"
node scripts/demo/activate-market-stage.mts --module commerce.tax --plan "$WORK/plan.json" --mode verify \
  --reviewed-plan-sha256 <same>
```

It refuses a module the active composition does not publish, a company-scoped or non-session operator, a changed
composition, and any explicit lifecycle state other than inactive/active. A refusal prints its reason.

### Prepare AKROS Merchandise photos and category labels

From `app`, check the original export against the checked-in AKROS catalog first. No sign-in or network is
needed. It enumerates distinct missing and invalid files in `product/` and `category/`, including variant photos,
and exits nonzero for an incomplete export. `validBytes` sums valid files once per distinct export path for storage sizing, not live bucket usage.

```bash
node scripts/demo/prepare-akros-catalog.mts check-export --directory /export
```

Run from `app` with a local export of the original `product/` directory, a reviewed batch and staff credentials
(`ONTOS_DEMO_SEED_URL`, `ONTOS_DEMO_SEED_EMAIL`, `ONTOS_DEMO_SEED_PASSWORD`). This targets the AKROS seller,
not the DEV seed tenant. Never run on STABLE without explicit approval. It does not crawl the shop.

```bash
node scripts/demo/prepare-akros-catalog.mts photos --directory /export/product --selection /review/batch.json
```

Start with `{"products":["product-id"],"categories":[]}`. The default checks the selected sources without catalog
writes. **This is a link-only operation, not an upload.** Do not use the database-backed Merchandise upload to
populate the library. First ingest originals into S3-compatible storage through Core Media and make them available
in the respective product libraries. This requires the Merchandise object-storage integration; configuring the
Shell bucket alone is not sufficient. Add `--apply` only after review. For each product, the command verifies
matching library bytes by SHA-256 before writing any references. Missing matches stop that product. Keep the
write checkpoints; variant edits use the resulting product version. Reruns skip completed products.
For categories, select a published product cover as in the staff picker, in a **second** batch:
`{"products":[],"categories":[{"id":"26","previous":"https://www.akros.cz/data/category/26.jpg","productId":"product-id"}]}`.
Use `previous: ""` for a missing image. Do not replace dedicated artwork with an unrelated cover. Review any
changed sources before retrying. Verify public photos and retire the legacy host only after the remaining catalog
and content references are cleared, before the domain moves.

To move the remaining old-shop photos to the public CDN bucket, run these two commands from `app`. Both are dry runs
without `--apply`, and both resume: a rerun skips photos already on disk, in the bucket or linked.

```bash
# Count, size on disk and hours. --apply downloads one photo per 15 s; any refusal stops the run. --live reads the
# live catalogue (staff credentials) instead of the checked-in one. --concurrency 16 downloads in parallel instead:
# from 4 requests at once up to 16, half as many and a 30 s wait after a refusal, stop after three in a row. Files from a hosting export are used as they are.
node scripts/demo/prepare-akros-catalog.mts fetch-export --directory /export
# Uploads to R2, proves every CDN address, then rewrites the product, variant and category references.
node scripts/demo/prepare-akros-catalog.mts publish-cdn --directory /export
```

`publish-cdn` needs the staff credentials above; `--apply` also needs `MEDIA_CDN_ORIGIN` (`https://cdn.…`) and
`MEDIA_CDN_S3_ENDPOINT`, `MEDIA_CDN_S3_BUCKET`, `MEDIA_CDN_S3_ACCESS_KEY_ID`, `MEDIA_CDN_S3_SECRET_ACCESS_KEY`. The bucket is
public: never point it at a Core Media bucket. Deploy a storefront whose `STOREFRONT_IMAGE_HOSTS` names the CDN host
first, otherwise it shows placeholders. Photos the old shop answered 404 for (an empty `<file>.gone` in the
export) are `removed` from the catalogue, so the shop shows its placeholder. Other missing or invalid files are
`unavailable` and keep the old address: add a valid file, or an empty `<file>.gone`, and rerun. `--apply` ends by reading
the catalogue again and fails while any product, variant or category still names the old shop.

Run `node scripts/demo/prepare-akros-catalog.mts labels` separately to preview the three spacing corrections
(categories 34, 35, 743). With `--apply`, only matching original name, heading and alt text fields on the original
IDs and slugs are corrected. Staff edits and URLs are preserved. No photo export is needed for this command.

### Import Czech AKROS information pages into Content

Use `--pages` on each of the three commands below with a separate inventory. Copy `akros-pages.json` to
`posts.json`, save each source page in `html/<slug>.html` respecting the site's crawl delay, and copy
`fixtures/akros-faq.html` to `html/faq.html` instead of downloading the nonexistent source FAQ. This fixture is
the previous storefront's Czech FAQ, not a runtime fallback. Review the legal texts with AKROS before release.

The importer uses a staff session scoped to the tenant, without creating an API key. It checks the published
revision and Czech `page-<slug>` selection after writing. Keep the upload receipts. Page mode skips already selected Czech
pages and refuses to replace removed selections or saved unselected revisions. Review changes to existing pages
with staff in Content; this is a migration, not a sync. Page mode needs Content permissions only. The STABLE
tenant and company are **not** the DEV defaults: use `AKROS` from `akros-staff-scope.mts` and explicit approval
for that target.

The 16 information pages only the old shop had are kept in `fixtures/akros-legacy-pages` (`posts.json` and `html/`, their
text copied once, without the old layout). Copy that directory to the inventory and run the same commands. They link
products, categories and PDF files, so the login also needs catalog read and the run needs the `MEDIA_CDN_*` settings of
`publish-cdn`: PDFs go to the public bucket, images to Content. Publish them together with the release that carries the
redirect map, which already sends their old addresses there. To drop a page, delete it from `posts.json` and `html/`, run
`generate-legacy-redirects.mts` again, and withdraw it in Content if it was published. Sixteen more pages of the old
shop (test, foreign, empty or outdated) are held until AKROS decides; their old addresses answer 410.

### Import the Czech AKROS blog into Content

Run from `app`. Save `https://www.akros.cz/blog-text-100` and inventory its article links in `posts.json`
(an array of `{ "url": "https://www.akros.cz/<slug>" }`), with each complete UTF-8 page in `html/<slug>.html`.
Use a complete inventory: the first pass allocates ARTICLE identities for forward references and cycles.

```bash
node scripts/demo/import-akros-blog.mts --inventory /path/to/inventory --dry-run
# Cache the original non-watermarked OG images, honoring the 15-second crawl delay:
node scripts/demo/import-akros-blog.mts --inventory /path/to/inventory --download-covers
# Publish articles with images with ONTOS_STAFF_PASSWORD supplied through the environment:
node scripts/demo/import-akros-blog.mts --inventory /path/to/inventory
```

The download step caches covers and inline images. Keep `uploads/` in the inventory: it records successful uploads per environment, variant and image digest so reruns reuse the asset.
The dry run is offline. It checks every document and reports unresolved links without consulting the catalog.
The write defaults are DEV AKROS; specify `--origin`, `--tenant`, `--company` and `--email` together for another target.
The staff login needs catalog read and Content editor rights. The importer resolves unique exact product slugs/SKUs and category slugs.
Merchandise maps company-local category keys to stable UUIDs; the shop resolves these against its current tree.
Home, contact and search results have no typed destination and remain plain text. Reruns reuse Czech `blog-<slug>` selections
or interrupted `AKROS blog: <slug>` items, save changed revisions over the current head and publish them. Source pages
have no publication dates. The author and biography are attribution, not article paragraphs.

Release order: `/blog` reads Content and shows the error page while Content is not reachable for the AKROS storefront.
Before this storefront reaches a stage, Content must be active for the AKROS Tenant, the Storefront API edge must hold
`ONTOS_GATEWAY_MODULE_API_KEY_CONTENT` and Content's entry in `ONTOS_GATEWAY_MODULE_BINDINGS`, and the `akros-storefront`
workload must be admitted to `contents.list` and `contents.read`; then run the import and check `/cs/blog` shows the cards.

### VAT baseline (`commerce.tax`) on stage

`seed-tax-baseline.mts` gives every company of a selling stage Tenant its VAT baseline through tax's real Actions,
from a company-scoped session of the operator, over the Shell's own endpoints: the seller is a VAT payer from
1 January 2024 (no company fixture says otherwise), and `cz.vat.standard` 21 % and `cz.vat.reduced` 12 % apply from
1 January 2024. VAT dates are Czech calendar dates, so both start at Prague midnight, the instant
`2023-12-31T23:00:00Z`, as finance writes and looks up its rules; tables print the Czech date (`od 1. 1. 2024`),
`--json` the instant. It first reads the state through tax's governed reads and plans only what is missing; a regime or
rule that somebody set differently is never overwritten and stops the plan by name. Before a write it asks the
Shell's "Proč?" explain endpoint whether the operator holds `commerce.tax.tax-rule.create` and
`commerce.tax.seller-vat-regime-declaration.declare` (and reads `…tax-rule-set.read`,
`…seller-vat-regime.read-at-instant`) in each company, and stops naming the missing one; an Action refusal names
the same right. A second `apply` plans nothing and adds no revision.

```bash
export ONTOS_DEMO_SEED_URL=https://ontos-stage.web-revolution.cz ONTOS_DEMO_SEED_TENANT_ID=<tenant>
export ONTOS_DEMO_SEED_EMAIL=<operator> ONTOS_DEMO_SEED_PASSWORD=<from a secret prompt>
node scripts/demo/seed-tax-baseline.mts --mode dry-run --wait-seconds 600   # table per company + plan fingerprint
node scripts/demo/seed-tax-baseline.mts --mode apply --companies-expected <n> --reviewed-plan-sha256 <fingerprint>
node scripts/demo/seed-tax-baseline.mts --mode verify --companies-expected <n>  # exits 1 unless every company has it
```

The human table names companies only; `--json` adds ids, the plan and per-write `created`. Only the demo, N1 and
AKROS playground Tenants are accepted. It needs only the Shell origin and a persona's credentials, never the host.
`--wait-seconds N` (any mode) re-observes every 10 s until each governed read answers and "Proč?" finds no missing
right, at most N seconds, so a run started right after a deploy waits for the release step instead of failing; a right
that never arrives is still reported by name.
`--companies-expected N` (apply and verify) is the Tenant's company count. The session lists only the companies the
operator can select and nothing it can read proves there are no others, so a run that selects a different number
refuses and says how many companies the operator cannot act for; it never passes with a company left out.

## Pseudonymous demo catalog (lane P/b)

The fixed demo company keeps its product/variant identities, prices, stock, category tree/order and offers; only
display text and photos change. Demo seeds use the neutral copy: `merchandise/scripts/seed-akros.mts` selects
`buildSroubshopEncoded()`, and the in-app „Obnovit demo data“ baseline (`generate-akros-baseline.mts`) is built from
it. Real-AKROS imports must use `buildAkrosEncodedFrom(source, demoId)` / `buildAkrosEncoded()`, which stay unchanged;
the generated source JSON is never edited. The neutral copy contains no source image URLs, so photos come from the
operator below as Core Media uploads, never hot links.

`scripts/demo/pseudonymize-akros-catalog.mts` uses only governed merchandise records/media reads and audited
`ChangeProductImages`, `UpdateProduct`, `UpdateCategory` Actions. It reads live (also staff-edited) descriptions,
parameters, variant labels and alt texts, not just seed copy. Audit history is retained, not rewritten. Czech
phrases are rewritten before declined brand names (rewriting is idempotent, so a resumed run matches its snapshot).

- **Plan** freezes per-record snapshots and the exact photo bytes/SHA-256 (only full renditions are uploaded) and
  writes `summary.json` with the approval fingerprint that apply/verify require. A source photo that no longer
  answers with an accepted image (≤ 5 MB JPEG/PNG/WebP) is listed as unavailable and dropped. The placeholder
  `/akros/products/image-unavailable.svg` is removed, never uploaded.
- **Photos**: at most 20 per product: main first, then distinct gallery/variant photos in order. Variants beyond the
  cap use the same product's main photo; the plan lists these groups (`overflowGroups`, in the source
  `product-35568` and `product-37766`). Marketing artwork (file name contains `banner`/`sekce`, e.g. the FVE banners)
  is never uploaded: it is replaced by the first photo of its category's representative product, or dropped
  (`brandedGraphics`).
- **Categories** (after all products): the first active, published product with a photo of the category itself
  (catalog order), otherwise the first one in its descendants ordered by category position. `imageSrc` becomes that
  product's `/obrazky/<product>/<asset>` only after an anonymous image response from the storefront, otherwise it
  is cleared. No category media links or static image hosting.
- **Apply** is resumable and never uploads a photo twice: already uploaded photos are recognized from the live
  gallery's governed media SHA-256, even when the local journal was lost. Prices, variant stock, SKU, quantity tiers
  and the category tree are rechecked; staff edits since the plan stop the run (re-plan with a new checkpoint).
- **Verify** re-reads every record: no brand text or source URL, consistent galleries (main = first photo, variant
  photos in the gallery), unchanged protected fields, category images anonymously deliverable.

„Obnovit demo data“ keeps the photos already uploaded to Core Media (gallery, variant and category photos of the
baseline products) and resets everything else to the neutral baseline. Should photos still be missing afterwards
(e.g. the reset ran before the first apply), run a fresh plan → apply → verify with a new checkpoint; it re-uses the
uploaded media and changes nothing else.

Local demo: `ONTOS_DEMO_SEED_URL=http://localhost:3020 ONTOS_AGENT_SETUP_EMAIL=obchod@demo.ontos
ONTOS_AGENT_SETUP_PASSWORD=… node scripts/demo/pseudonymize-akros-catalog.mts --mode plan --seed-images
--checkpoint .scratch/pseudonym-catalog`, repeat until the summary prints, then `--mode apply` and `--mode verify`
with `--approved <fingerprint>` (storefront on http://localhost:3070). Only the stage and local demo are accepted.

**Operator rights.** Catalog edits require the company's reviewed merchandise cells in the canonical
Role. The retired catalog-grant tuple helper has been removed. Use the reviewed seed and Access
administration, not direct engine writes or `read_all`/`write_all` aliases. Source changes do not
provision an operator or authorize an apply.

### Stage runbook — plan first; apply only after lane T cutover and parent approval

Operator-local inputs (set them in your shell; nothing here depends on a particular checkout):

| Variable                       | Meaning                                                                                                                                                                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ONTOS_STAGE_REMOTE_RUNNER`    | Remote runner: pipes a committed `scripts/demo/*.mts` script into the stage app container over the Zerops VPN SSH host `app` (pinned known_hosts, `StrictHostKeyChecking=yes`), with the operator credentials on stdin, never argv/env. Each call is limited to 300 s. |
| `ONTOS_STAGE_KNOWN_HOSTS`      | Pinned known_hosts file for `app`. Every deploy replaces the container and its host key: re-pin it after each deploy (from the key the authenticated Zerops control plane reports), never with trust-on-first-use.                                                     |
| `ONTOS_CATALOG_CHECKPOINT_DIR` | Owner-only local copy of the operator checkpoint (mode 700).                                                                                                                                                                                                           |

Every run stops starting new records after 200 s, so one remote call never times out; repeat a mode until it prints
`complete=true`. Never run two batches at once. The checkpoint lives in the app container
(`/var/www/ontos-pseudonym-catalog-v2`), which **every deploy replaces**: back it up after each batch and restore it
before a batch when the container is new. A deploy during a batch kills it without output; re-pin, restore and
rerun, the operator resumes from the last backup. macOS tar must not add AppleDouble (`._*`) files to the archive
(flags below).

```sh
REMOTE=$ONTOS_STAGE_REMOTE_RUNNER
LOCAL=$ONTOS_CATALOG_CHECKPOINT_DIR
SSH="ssh -o UserKnownHostsFile=$ONTOS_STAGE_KNOWN_HOSTS -o StrictHostKeyChecking=yes -o BatchMode=yes app"
restore() { [ ! -d "$LOCAL" ] || $SSH test -d /var/www/ontos-pseudonym-catalog-v2 || COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -C "$LOCAL" -cf - . | $SSH 'mkdir -m 700 -p /var/www/ontos-pseudonym-catalog-v2 && tar -C /var/www/ontos-pseudonym-catalog-v2 -xf -'; }
backup() { mkdir -m 700 -p "$LOCAL" && $SSH tar -C /var/www/ontos-pseudonym-catalog-v2 -cf - . | tar --no-xattrs -C "$LOCAL" -xf -; }
# 0. Operator rights (once): plan, review, apply the printed fingerprint (the plan file lives in the container).
# 1. Plan (read-only), repeat until complete=true and the summary JSON is printed:
restore; "$REMOTE" scripts/demo/pseudonymize-akros-catalog.mts --mode plan; backup
# Review "$LOCAL/summary.json"; only the lane P parent authorizes apply.
APPROVED=$(sed -n 's/.*"fingerprint":"\([0-9a-f]*\)".*/\1/p' "$LOCAL/summary.json")
# 2. Apply (after lane T snapshot + real-host cutover and parent approval), repeat until complete=true:
restore; "$REMOTE" scripts/demo/pseudonymize-akros-catalog.mts --mode apply --approved "$APPROVED"; backup
# 3. Verify (read-only), repeat until complete=true:
restore; "$REMOTE" scripts/demo/pseudonymize-akros-catalog.mts --mode verify --approved "$APPROVED"; backup
```

`summary.json` states the expected apply effort (`estimatedApplyBatches`, `estimatedApplyMinutes`); stop on any
error instead of retrying concurrently, and do not delete the checkpoint after a partial apply. Do not run other
catalog/market migrations meanwhile. Keep the local copy until verification is signed off, then delete exactly that
directory. Deploying this code authorizes no apply.

## Known issues

- Operational warmup uses existing reviewed demo people. It creates no synthetic warmup accounts or
  reader Roles. Its browser request guard still blocks business writes. Previously created live
  warmup people need a separate authorized retirement; this source cutover does not delete them.
- The canonical stage accounts file requires `tenants[].moduleKey`. The module must be declared by
  the supplied composition. Core no longer chooses a business module when the field is absent.

- Authorization v2 retired the `provision-current-actions` command and the legacy scoped-role policy
  (ADR-0030). The local `mise run demo:up` seeds the reviewed demo policy through `reset-permissions.mts`; no blanket
  `demo@test.com` Action grants are created.
- The shell signs sessions into `__Secure-better-auth.session_token`, but the API-key Better Auth instance
  reads `better-auth.session_token` over plain http. Issuing an API key from a browser session on
  `http://localhost` therefore returns 401. `reset-permissions.mts` sends the session under both names.
- On the work and finance pages, the lists stay empty until you click **Načíst úkoly** or
  **Obnovit**. Data appears after that click.
- The outbox worker host logs `OutboxWorkerDescriptorError` about every second for the inventory,
  price-group-catalog and privacy workers, because those owners are not in the composition. During
  the first seconds, before the composition is published, the shell also logs
  `InstalledModuleCatalogUnavailableError`. Both are harmless for the demo.
- A disabled account's open session is sent to sign-in with „Účet nemá přístup“; a session the Shell no longer
  accepts is sent there with „Přihlášení vypršelo“. If a browser holds a session from another OntOS instance on
  `localhost:3020` and still sees "Přihlášené prostředí je dočasně nedostupné", sign out
  (`POST /shell-super-app-api/auth/sign-out`) and sign in again.

### Kontrola 24 českých e-mailů přes Cloudflare (Sales Stable)

V adresáři `app` spusťte `node scripts/demo/sales-stable-email-check.mts`. Bez parametrů pouze sestaví a ověří
24 ukázek. Nepotřebuje databázi ani tajné údaje. Zprávy 1–19 používají smyšlená data, 20 je náhled aktivace
bez odkazu, 21–24 jsou ukázky českých textů z Communications, nikoli živé přihlašovací operace.

Pouze pro schválenou zkoušku v kontejneru aplikace Sales Stable nastavte dočasně `EMAIL_CHECK_TO` a nezávisle
`EMAIL_CHECK_CONFIRM` na stejnou kontrolní adresu Gmailu. Potom spusťte `node scripts/demo/sales-stable-email-check.mts --odeslat-24`.
Použije se stávající konfigurace Cloudflare, nikoli SMTP. Žádné kopie ani odkazy pro přihlášení. Test nemění nastavení
e-shopů, nečte objednávky a nespouští se nasazením. Při chybě zastaví bez opakování. Přijetí poskytovatelem není
důkaz doručení do schránky. Zámek `.zerops/state/sales-stable-email-check-24.lock` brání opakování pouze ve stejném
kontejneru; před dalším během ověřte předchozí výsledky, nespouštějte souběžně na více instancích.
