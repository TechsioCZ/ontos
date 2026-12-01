# Portal Auth e-mail texts, version 1: review pack (#1795, part A)

**Status: NOT APPROVED.** The code still marks these texts `PENDING-APPROVER`. This document records
no approval. The receipt at the end is blank on purpose and only the named people fill it.

- Reviewers: the **Auth owner** (is what the text says about security true and sufficient) and the
  **product owner** (wording, language, naming).
- Prepared at commit `6c5e2eaa7c`.
- Source of the texts:
  [`portal-auth-copy-draft.ts`](../../../verticals/communications/src/domain/catalog/portal-auth-copy-draft.ts).

## What you are asked to decide

For each of the six texts: approve it exactly as shown for a named Tenant and scope, or say what must
change. Any change of any character makes a new digest, so it is a new version that needs review
again. Do not edit the texts in this document; write the change into the receipt notes or an answer
to a question below.

The content digest identifies the subject, the body and the placeholder declarations only. It does
**not** identify the message type, language, channel, Tenant or scope, so the receipt records those
next to it.

What an approval does not do:

- It does not switch anything on. A text is used only after an authorised administrator prepares and
  activates it as the Tenant's own revision.
- It does not cover the direct Auth delivery route, which sends its own English texts from
  `commerce-customer-context/api/portal-auth/provider/transactional-email.ts`.
- It does not cover the invitation e-mail or any other message type.

## The six texts at a glance

| Text | Flow             | Language | Required placeholder    | Content digest                                                     |
| ---- | ---------------- | -------- | ----------------------- | ------------------------------------------------------------------ |
| T1   | `verify-email`   | cs       | `{{verification_link}}` | `ada39fc70e202e9916c91fe422f32dcbdc068dcdd951f5ad56906ffe4e1287e8` |
| T2   | `verify-email`   | en       | `{{verification_link}}` | `6fbe6883420b43d53ac2399c77d5e0ee201b9bf7293f191f66a8c934d4eb4958` |
| T3   | `reset-password` | cs       | `{{reset_link}}`        | `bb39f96170d67022c55e29d1ced180a6bd9246bd999ed1805556862725333865` |
| T4   | `reset-password` | en       | `{{reset_link}}`        | `c18accecd0fb28e2d147e17a69838a78cf757d2f67b5e51f96c6219757b5af9e` |
| T5   | `otp`            | cs       | `{{otp_code}}`          | `cb1fe22a30445d22b0672dac10a7d8f1bff5eeddb99172613872fce3ca63039f` |
| T6   | `otp`            | en       | `{{otp_code}}`          | `bf195f673833fc7fd3216862a2836fe47533af8c1b5a56918f76d4ab737ee595` |

All six use channel `email`. Czech is the language while no trusted recipient locale exists.

## Facts the texts rely on

Read from the code at `6c5e2eaa7c`; not tested again for this pack. The texts state no number.

| Flow             | Valid for                                              | Use                                                                   |
| ---------------- | ------------------------------------------------------ | --------------------------------------------------------------------- |
| `verify-email`   | 15 minutes (`emailVerification.expiresInSeconds` 900)  | The link is spent when used                                           |
| `reset-password` | 15 minutes (`password.resetTokenExpiresInSeconds` 900) | The link is spent when used; a reset also ends the account's sessions |
| `otp`            | 10 minutes (`otpPeriodMinutes`)                        | Spent when used or after 5 failed attempts; a newer code replaces it  |

How the text reaches the reader: each paragraph below is one paragraph of the e-mail. The renderer
adds no greeting, signature, footer or service name. The link or code that Auth supplies goes where
the placeholder stands, as plain text, also in the HTML version (no hyperlink markup is added). The
sender name and address are delivery configuration and are not part of this review.

## The texts

### T1. E-mail address confirmation, Czech (cs)

- Message type: `commerce.customer-context.portal-auth.verify-email-message`
- Channel: `email`
- Placeholders: required `{{verification_link}}` (value supplied by Auth); optional none
- Version: 1
- Content digest: `ada39fc70e202e9916c91fe422f32dcbdc068dcdd951f5ad56906ffe4e1287e8`
- Scope: not decided; see the receipt

**Subject:** Potvrďte svou e-mailovou adresu

**Body:**

> Dobrý den,
>
> pro dokončení registrace potvrďte prosím svou e-mailovou adresu kliknutím na odkaz:
>
> {{verification_link}}
>
> Odkaz platí jen omezenou dobu a lze jej použít jen jednou. Pokud jste o registraci nežádali, tento e-mail ignorujte, nic se nestane.

### T2. E-mail address confirmation, English (en)

- Message type: `commerce.customer-context.portal-auth.verify-email-message`
- Channel: `email`
- Placeholders: required `{{verification_link}}` (value supplied by Auth); optional none
- Version: 1
- Content digest: `6fbe6883420b43d53ac2399c77d5e0ee201b9bf7293f191f66a8c934d4eb4958`
- Scope: not decided; see the receipt

**Subject:** Confirm your email address

**Body:**

> Hello,
>
> To finish creating your account, please confirm your email address using this link:
>
> {{verification_link}}
>
> The link is valid for a limited time and can be used only once. If you did not ask for this, ignore this email; nothing will happen.

### T3. Password reset, Czech (cs)

- Message type: `commerce.customer-context.portal-auth.reset-password-message`
- Channel: `email`
- Placeholders: required `{{reset_link}}` (value supplied by Auth); optional none
- Version: 1
- Content digest: `bb39f96170d67022c55e29d1ced180a6bd9246bd999ed1805556862725333865`
- Scope: not decided; see the receipt

**Subject:** Obnovení hesla

**Body:**

> Dobrý den,
>
> obdrželi jsme žádost o obnovení hesla. Nové heslo nastavíte na tomto odkazu:
>
> {{reset_link}}
>
> Odkaz platí jen omezenou dobu a lze jej použít jen jednou. Pokud jste o obnovení hesla nežádali, tento e-mail ignorujte; vaše heslo zůstává beze změny. Nikomu odkaz nepředávejte.

### T4. Password reset, English (en)

- Message type: `commerce.customer-context.portal-auth.reset-password-message`
- Channel: `email`
- Placeholders: required `{{reset_link}}` (value supplied by Auth); optional none
- Version: 1
- Content digest: `c18accecd0fb28e2d147e17a69838a78cf757d2f67b5e51f96c6219757b5af9e`
- Scope: not decided; see the receipt

**Subject:** Reset your password

**Body:**

> Hello,
>
> We received a request to reset your password. You can choose a new one using this link:
>
> {{reset_link}}
>
> The link is valid for a limited time and can be used only once. If you did not ask for this, ignore this email; your password stays unchanged. Do not share the link with anyone.

### T5. One-time sign-in code, Czech (cs)

- Message type: `commerce.customer-context.portal-auth.otp-message`
- Channel: `email`
- Placeholders: required `{{otp_code}}` (value supplied by Auth); optional none
- Version: 1
- Content digest: `cb1fe22a30445d22b0672dac10a7d8f1bff5eeddb99172613872fce3ca63039f`
- Scope: not decided; see the receipt

**Subject:** Váš jednorázový kód

**Body:**

> Dobrý den,
>
> váš jednorázový kód pro přihlášení je:
>
> {{otp_code}}
>
> Kód platí jen omezenou dobu a lze jej použít jen jednou. Pokud jste se nepřihlašovali, tento e-mail ignorujte a kód nikomu nesdělujte.

### T6. One-time sign-in code, English (en)

- Message type: `commerce.customer-context.portal-auth.otp-message`
- Channel: `email`
- Placeholders: required `{{otp_code}}` (value supplied by Auth); optional none
- Version: 1
- Content digest: `bf195f673833fc7fd3216862a2836fe47533af8c1b5a56918f76d4ab737ee595`
- Scope: not decided; see the receipt

**Subject:** Your one-time code

**Body:**

> Hello,
>
> Your one-time sign-in code is:
>
> {{otp_code}}
>
> The code is valid for a limited time and can be used only once. If you did not try to sign in, ignore this email and do not share the code with anyone.

## Questions for the reviewers

These are open questions, not findings that a text is wrong. No text was changed.

| No. | Texts      | For           | Question                                                                                                                                                                                     |
| --- | ---------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | all        | Product       | No text says which service or company is writing (no "OntOS Commerce", no signature). The direct route texts do name OntOS Commerce. Is leaving it out intended?                             |
| Q2  | all        | Auth, product | "Valid for a limited time" gives no duration. Should the text state it? A stated number must then change whenever the setting changes.                                                       |
| Q3  | T1, T3, T5 | Product       | The Czech texts address one person with plural participles ("nežádali", "nepřihlašovali"). Standard formal address to one person uses the singular ("nežádal/a"). Is the plural form wanted? |
| Q4  | T1 to T4   | Product       | The link is inserted as plain text, so the mail program decides whether it is clickable. Is that acceptable with "kliknutím na odkaz" and "using this link"?                                 |
| Q5  | T1, T2     | Auth          | "Nic se nestane" / "nothing will happen": the account already exists, unconfirmed, when this e-mail is sent. Is the sentence accurate enough?                                                |
| Q6  | T1, T2     | Auth          | A repeated request for the confirmation e-mail goes through the same flow. Do "dokončení registrace" / "finish creating your account" fit every case in which it is sent?                    |
| Q7  | T1, T2     | Auth          | The reset texts say not to pass the link on; the confirmation texts do not. Is the difference intended?                                                                                      |
| Q8  | T2, T4     | Product       | English says "If you did not ask for this"; Czech names the registration or the password reset. Should English be as specific?                                                               |
| Q9  | T3         | Product       | "Nové heslo nastavíte na tomto odkazu" reads unusually. Would "pomocí tohoto odkazu" be preferred?                                                                                           |
| Q10 | T3, T4     | Auth, product | A completed reset ends the account's sessions. Should the reader be told?                                                                                                                    |
| Q11 | T5, T6     | Auth          | "Do not share the code" is tied to the sentence for people who did not try to sign in. Should everyone who receives a code be told never to share it?                                        |
| Q12 | T5, T6     | Auth          | For someone who did not try to sign in, is "ignore this e-mail" enough, or should it advise changing the password or contacting support? No support contact is decided.                      |
| Q13 | T5, T6     | Auth          | The texts call it a sign-in code. Please confirm there is no other situation in which Auth e-mails this code.                                                                                |
| Q14 | T5, T6     | Auth, product | A newer code replaces the earlier one. Should the text say that only the latest code works?                                                                                                  |
| Q15 | all        | Auth, product | Is the approval meant for one Tenant and scope, or for every Tenant that later adopts the same digest? The receipt assumes one Tenant and scope per row; add rows if more are meant.         |

## Does an approval given now still apply after D22?

**Yes for the text and digest, as D22 stood when compared.** Compared with
`feat/d22-messaging-adapter` at `b8168f5c4e` (2026-12-01, unmerged and still moving):

| Item                                                                               | Result                                                                                                 |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `portal-auth-copy-draft.ts`                                                        | Identical file (blob `e4bd9b7c48`), so all six subjects, bodies, placeholders and digests are the same |
| Digest computation (`templateContentDigest`)                                       | Identical                                                                                              |
| The three message types: keys, revision 1, one required owner-rendered placeholder | Unchanged                                                                                              |
| Auth lifetimes and one-time code settings (`config.ts`, `mfa/plugin.ts`)           | Identical files                                                                                        |
| Direct route texts (`transactional-email.ts`)                                      | Identical file                                                                                         |

The same copy file blob is also on `t3/no-verification-resend` (`ba99aba90e`),
`t3/acceptance-remaining-gaps` (`4b36a67cff`), `t3/invitation-production-chain` (`26ad31fe87`) and
`t3/release-and-callback-gaps` (`71e2ebdf31`). Uncommitted work was not inspected.

D22 changes things around the texts, not the texts: it renders the finished content in
Communications and sends it, checks the content digest again before handoff, and changes which source
states stop a message. It adds two invitation texts to the same review script; they are not part of
this approval.

Before relying on this after the merge, this must still print `e4bd9b7c48`:

```sh
git rev-parse --short=10 HEAD:app/verticals/communications/src/domain/catalog/portal-auth-copy-draft.ts
```

The answers to Q5 to Q14 are about behaviour. Check them against the merged D22 code, not only
against `6c5e2eaa7c`.

## Reproduce

From `app/verticals/communications`:

```sh
mise exec -- node scripts/review-portal-auth-copy-draft.mts
```

It is read-only and prints all six texts with their digests (standard output SHA-256
`57e42f367d3c87f1d8fa99a8e6f6420dae4dd71fac4d47eeccef1ce02dcca968`). With `--scope` and `--reason`
it also prints the six `prepare-template-revision` payloads.

## Approval receipt (blank)

To be completed by the approvers themselves. A blank field means not approved. Filling this in does
not by itself change the code marker; that is part B of #1795.

### Receipt T1: `verify-email` / `cs`

| Field                                               | Value                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| Content digest                                      | `ada39fc70e202e9916c91fe422f32dcbdc068dcdd951f5ad56906ffe4e1287e8` |
| Message type                                        | `commerce.customer-context.portal-auth.verify-email-message`       |
| Language and channel                                | `cs`, `email`                                                      |
| Tenant                                              |                                                                    |
| Scope (`tenant` or `legal-entity:<uuid>`)           |                                                                    |
| Auth owner: approver                                |                                                                    |
| Auth owner: date                                    |                                                                    |
| Auth owner: decision (approved or change needed)    |                                                                    |
| Product owner: approver                             |                                                                    |
| Product owner: date                                 |                                                                    |
| Product owner: decision (approved or change needed) |                                                                    |
| Notes                                               |                                                                    |

### Receipt T2: `verify-email` / `en`

| Field                                               | Value                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| Content digest                                      | `6fbe6883420b43d53ac2399c77d5e0ee201b9bf7293f191f66a8c934d4eb4958` |
| Message type                                        | `commerce.customer-context.portal-auth.verify-email-message`       |
| Language and channel                                | `en`, `email`                                                      |
| Tenant                                              |                                                                    |
| Scope (`tenant` or `legal-entity:<uuid>`)           |                                                                    |
| Auth owner: approver                                |                                                                    |
| Auth owner: date                                    |                                                                    |
| Auth owner: decision (approved or change needed)    |                                                                    |
| Product owner: approver                             |                                                                    |
| Product owner: date                                 |                                                                    |
| Product owner: decision (approved or change needed) |                                                                    |
| Notes                                               |                                                                    |

### Receipt T3: `reset-password` / `cs`

| Field                                               | Value                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| Content digest                                      | `bb39f96170d67022c55e29d1ced180a6bd9246bd999ed1805556862725333865` |
| Message type                                        | `commerce.customer-context.portal-auth.reset-password-message`     |
| Language and channel                                | `cs`, `email`                                                      |
| Tenant                                              |                                                                    |
| Scope (`tenant` or `legal-entity:<uuid>`)           |                                                                    |
| Auth owner: approver                                |                                                                    |
| Auth owner: date                                    |                                                                    |
| Auth owner: decision (approved or change needed)    |                                                                    |
| Product owner: approver                             |                                                                    |
| Product owner: date                                 |                                                                    |
| Product owner: decision (approved or change needed) |                                                                    |
| Notes                                               |                                                                    |

### Receipt T4: `reset-password` / `en`

| Field                                               | Value                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| Content digest                                      | `c18accecd0fb28e2d147e17a69838a78cf757d2f67b5e51f96c6219757b5af9e` |
| Message type                                        | `commerce.customer-context.portal-auth.reset-password-message`     |
| Language and channel                                | `en`, `email`                                                      |
| Tenant                                              |                                                                    |
| Scope (`tenant` or `legal-entity:<uuid>`)           |                                                                    |
| Auth owner: approver                                |                                                                    |
| Auth owner: date                                    |                                                                    |
| Auth owner: decision (approved or change needed)    |                                                                    |
| Product owner: approver                             |                                                                    |
| Product owner: date                                 |                                                                    |
| Product owner: decision (approved or change needed) |                                                                    |
| Notes                                               |                                                                    |

### Receipt T5: `otp` / `cs`

| Field                                               | Value                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| Content digest                                      | `cb1fe22a30445d22b0672dac10a7d8f1bff5eeddb99172613872fce3ca63039f` |
| Message type                                        | `commerce.customer-context.portal-auth.otp-message`                |
| Language and channel                                | `cs`, `email`                                                      |
| Tenant                                              |                                                                    |
| Scope (`tenant` or `legal-entity:<uuid>`)           |                                                                    |
| Auth owner: approver                                |                                                                    |
| Auth owner: date                                    |                                                                    |
| Auth owner: decision (approved or change needed)    |                                                                    |
| Product owner: approver                             |                                                                    |
| Product owner: date                                 |                                                                    |
| Product owner: decision (approved or change needed) |                                                                    |
| Notes                                               |                                                                    |

### Receipt T6: `otp` / `en`

| Field                                               | Value                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| Content digest                                      | `bf195f673833fc7fd3216862a2836fe47533af8c1b5a56918f76d4ab737ee595` |
| Message type                                        | `commerce.customer-context.portal-auth.otp-message`                |
| Language and channel                                | `en`, `email`                                                      |
| Tenant                                              |                                                                    |
| Scope (`tenant` or `legal-entity:<uuid>`)           |                                                                    |
| Auth owner: approver                                |                                                                    |
| Auth owner: date                                    |                                                                    |
| Auth owner: decision (approved or change needed)    |                                                                    |
| Product owner: approver                             |                                                                    |
| Product owner: date                                 |                                                                    |
| Product owner: decision (approved or change needed) |                                                                    |
| Notes                                               |                                                                    |
