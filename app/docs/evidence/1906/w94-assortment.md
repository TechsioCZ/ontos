# Assortment by Action in the composed world, with a real staff session (w94, #1906)

Lane B2 reported that the composed world still wrote Assortment's Rule and Binding by SQL. This note records what changed, what the
Cart needs from Assortment, and what stays Assortment's own fixture.

## What changed

- The world that seeds by Actions (`seedByActions`) serves the Shell's production authentication service instead of a double
  (`tests/support/owner-staff-session.ts`). The staff Principal is a provider user with a password, bound to the Principal in
  the staff namespace, signs in at the Shell's own `auth/sign-in` route and selects the seller company through
  `auth/legal-entity/switch`. Its calls then carry `authMethod: 'session'` (`via: 'session'` in `owner-actions.ts`).
- The Product's VISIBILITY Rule and its Binding to the world's Market and Storefront application are written by Assortment's
  own Actions: `create-rule` as the API key, `create-applicability-binding` as the staff session (`owner-seeds.ts`,
  `seedProductVisibilityByActions`). The test asserts both invocations in `core.action_invocations` with their auth methods
  (`session`, `api_key`).

## Why the Binding runs as the session and the Rule as the API key

- Storefront Registry's `current-storefront-application` read accepts Assortment's proof of a staff member's proposed Binding
  only for a staff session (`isStaffBindingProof` requires `authMethod: 'session'`). The API key was refused 403.
- A session's Tenant-context assertion for a company-free Action (`create-rule`) is bound to that one Action
  (`tenantActionKey`). The Shell never delegates it: Assortment's proof that the Product is Current asks Catalog through a
  delegated context, and the delegation's scope resolution refuses it (`OperationContextDenied`, "This assertion authorizes
  only the Action it was issued for"). So `create-rule` for a PRODUCT Rule runs by the API key, as before.

## What the Cart needs from Assortment

A VISIBILITY PRODUCT Rule with its Binding is not enough. With it alone, the Guest's add of the Product is refused
`503 ACTION_SERVICE_UNAVAILABLE`; with the PURCHASE Rule added it is accepted (run of `cart-world-seeds-actions`, Guest).
The Cart's purchase admission asks Assortment's PURCHASE decision (`admit-purchase-candidate`, #1952), which has its own
Rules and Bindings.

## What stays SQL, and why it stops here

| Group                                                                                                    | Owner        | Issue / reason                                                                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PURCHASE Rule and its Binding (`assortmentPolicyOf`)                                                     | Assortment   | `create-rule` answers 503 `action_permission_check_failed` for a PURCHASE Rule: `assortment-currentness.ts` knows a Rule as Current only as a VISIBILITY Rule on a Catalog PRODUCT. No issue, ADR or context document found specifies it (see the question). |
| Stock (Position and quantity)                                                                            | Inventory    | `correct-stock-position` has no Action; `establish-stock-sharing-eligibility` answers 503 (lane w95).                                                                                                                                                        |
| Identity infrastructure (Tenant, companies, Principals, API keys, the staff user's binding, role grants) | Core / Shell | Not an owner's business fact; created by the world's own setup like a deployment's invitation and grant scripts.                                                                                                                                             |

## Question for the Assortment owner (not decided here)

Which Current contract applies to a PURCHASE Rule authored by a staff member, so that `create-rule` and
`create-applicability-binding` can accept it? #1286 is Inventory's issue (W03), not Assortment's, and names no such contract;
`docs/contexts/assortment/CONTEXT.md` defines the PURCHASE decision but not the Current of its authoring. A decision is needed
on whether a PURCHASE Rule selector (PRODUCT, VARIANT, ALL) is proved Current by Catalog's `assortment-product-current` read
the way a VISIBILITY PRODUCT Rule is, and which owners prove its Binding's scope.
