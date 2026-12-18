# Storefront Registry address reads

[ADR-0038](../../../docs/adr/0038-storefront-registry-owns-public-addresses.md) and
[#2244](https://github.com/TechsioCZ/ontos/issues/2244) place address history in Storefront Registry.
The standalone storefront no longer hosts a consumer API. Public callers use the
[Storefront API](COMMERCE_STOREFRONT_API_CONSUMER.md). Internal consumers need both Registry facts
and separate evidence of current eligibility.

## Host transfers

Release keeps the original reservation. Use the critical `transfer-storefront-host` Action with
the released revision, reason and an active destination in the same Tenant. Registry rejects
a host with any address, preferred language host or site scope in its history. A successful
transfer appends a journal revision and emits a host change. Consumers must read the live binding
again before using it.

## Read contract

Use the [request and response schemas](../../packages/storefront-url-contracts/src/apis/storefront-addresses.ts)
and the [governed client](../../packages/storefront-url-contracts/src/api/storefront-addresses-client.ts) for
`POST /storefront-registry-api/reads/storefront-addresses`. Specify the Tenant, registration UUID
and storefront application key together. Registry checks them against the authenticated scope.
Search and Channel Publication each need a dedicated workload identity scoped to that application.
A Tenant-wide workload binding alone is insufficient. Never supply a customer session, a Storefront
Client credential or an assertion intended for a storefront deployment.

| Query       | Meaning                                                                                |
| ----------- | -------------------------------------------------------------------------------------- |
| `PROFILE`   | Read live hosts, languages, indexability and the profile and address revisions.        |
| `LINKS`     | Resolve up to 100 verified Product IDs in one language to current B2C canonical links. |
| `ADDRESS`   | Read a normalized host and path, including any reservation or retirement.              |
| `TARGET`    | Find a current canonical or explicit retirement in one language.                       |
| `INVENTORY` | Read up to 200 rows for a host and path prefix. Include non-public rows.               |

A point read returns `FOUND` or `UNKNOWN` at a revision. The optional canonical in a found result
names the current destination. A reservation, retirement or missing destination gives no right to
publish a URL. Never concatenate a title, slug or Variant identifier to make a link.

Publication must use an exact host and path prefix from the current `PROFILE.siteScopes`.
An authorized application revision records these areas in `routing.siteScopes`.
Released hosts disappear from the publication list. Staff can still inspect reserved history.
Start inventory without a cursor. On `PAGE`, retain the entire returned cursor for the next request
in the same application and area. Only `COMPLETE` ends a successful traversal, including an empty
one. On `CONFLICT`, discard the partial pass and start again. Bound retries and reread the profile first. Correct an `INVALID_REQUEST` before retrying. On denial, interruption,
`UNAVAILABLE` or transport failure, retain an indeterminate outcome and withhold publication.
Inventory completeness says nothing about completeness of translations, visible products or offers.

## Release and recovery

Check current host, lifecycle, language, indexability and owner eligibility at release. Treat change
signals as reasons to reread. Reconcile from Registry even after a lost signal. Suspend dependent
publication during an unconfirmed restore. A previous sitemap, search index or cached redirect
cannot establish current disclosure or reconstruct reservations.

## Workload setup

Enroll a separate service principal for each reader with the standard
`commerce.storefront-registry.address-reader` workload. An authorized operator grants each
application and purpose separately through `manage-storefront-reader`. A grant takes effect
on commit. Revocation invalidates the next read, independently of scheduled routing changes.
The Registry keeps separate revision histories for `SEARCH` and `PUBLICATION`. A principal
cannot change purposes. Existing routing JSON confers no authority.
The former storefront-consumer workload grants no access. No endpoint registration is needed.

Search requests a fresh Shell gateway assertion for Registry with its own API key. It may read
only `LINKS`, after verifying the hits. Configure `ONTOS_SHELL_GATEWAY_BASE_URL` and the secret
`ONTOS_SEARCH_ADDRESS_CONSUMER_CREDENTIALS`, an array of objects with `tenantId`, `principalId`,
`apiKey` only. Remove the old `applications` field before deploying. Search takes the application UUID
from the verified request scope and checks it against live admission when available.
On the demo trunk's `app` container the host derives `ONTOS_SHELL_GATEWAY_BASE_URL` itself; the
credentials go into the `commerce-search` entry of `ONTOS_OWNER_SECRETS_JSON`
([Secrets](DEPLOYMENT.md#secrets)), one entry per Tenant. Without them Search logs
`storefront-link-lookup-not-configured` and every Product, Category and Content hit answers its link as
temporarily unavailable.
An unavailable owner yields no link. For an exact Variant, set `routing.variantParameter` to the approved query name. Search uses
the shared link formatter only for current Variant evidence from the verified hit. Neither an
unconfirmed Variant nor a missing parameter authorizes an exact link. Category publication
still needs owner proof.

Publication may use all five queries. Read the profile before and after the inventory and
check both revisions and the live host set again before release. Reconcile on any difference.
The D27 adapter and joint publication, withdrawal and restore checks remain outstanding.

## Language operations

A staff member with `commerce.storefront-registry.storefront-language.change` calls
`change-storefront-language` with an idempotency key, the application reference, its observed
revision, a reason, the language tag, the proposed ordered `languages` array and the current
`defaultLanguage` if set. The complete array lets Registry validate cross-language collisions.
Only the named route may change. `CREATE` appends a disabled route and can designate the first
language as default. `PREPARE` changes the route configuration while preserving visibility.
`ENABLE` and `DISABLE` change only its enabled flag. Enabling requires a current host and
never assigns an address. Disabling retains all reservations.

Use `revise-storefront-application` for publication settings including explicit default and
x-default designations. When supplying routing, repeat the current language array unchanged.
A stale revision or a conflicting change returns HTTP 409. Reread before issuing a new command.
A language change preserves the latest application revision's effective interval, including a
future activation date. Invalidate consumers at the scheduled boundary as well as on writes.

## Registry invalidation

| Outbox event                                                     | Trigger                                                           |
| ---------------------------------------------------------------- | ----------------------------------------------------------------- |
| `commerce.storefront-registry.storefront-host-changed.v1`        | Host claim, release or transfer                                   |
| `commerce.storefront-registry.storefront-reader-changed.v1`      | Reader grant or revocation                                        |
| `commerce.storefront-registry.storefront-application-revised.v1` | Application revision, including indexing and default designations |
| `commerce.storefront-registry.storefront-language-changed.v1`    | Language creation, preparation, enablement or disablement         |
| `commerce.storefront-registry.storefront-address-changed.v1`     | Address assignment, move or retirement                            |

Treat each event as a reason to read current Registry state again. Consumers must also
reconcile after an interruption or a restore, since delivery alone cannot establish that
a previously published address remains current.
