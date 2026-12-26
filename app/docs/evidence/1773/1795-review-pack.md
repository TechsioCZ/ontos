# Portal Auth e-mail texts, version 1: review pack (#1795, part A)

**Status: NOT APPROVED.** The code still marks these texts `PENDING-APPROVER`. This document records
no approval. The receipt at the end is blank on purpose and only the named people fill it.

- Reviewers: the **Auth owner** (is what the text says about security true and sufficient) and the
  **product owner** (wording, language, naming).
- Prepared at commit `6c5e2eaa7c`. The facts around the texts were read again on 2026-12-25 at
  `99656a3056` (#2350). No text, digest, question or receipt changed.
- Source of the texts:
  [`portal-auth-copy-draft.ts`](../../../verticals/communications/src/domain/catalog/portal-auth-copy-draft.ts).

## Read this first

1. **By default these six texts are not used.** The default Auth e-mail route is the direct one
   (`DIRECT`), which sends its own, different English texts. Approving and activating these texts
   sends none of them unless the deployment also declares the Communications route. That route has a
   sender on `main` since D22 was merged (`24eeb00751`, 2026-12-07). Without provider settings for the
   Tenant it still sends nothing.
2. **The password reset link does not open a page.** The reset request passes no address to continue
   to. Opening the link returns only `{"outcome":"PASSWORD_RESET_PENDING"}`. No page in this
   repository lets a reader set a new password, although T3 and T4 say they can at that link. A
   storefront outside this repository is not ruled out. See Q16.
3. **The confirmation link does not open a page either.** It returns a technical answer (on success
   `{"outcome":"EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT"}`), and that one opening confirms the
   address and spends the link. See Q16.

## How to fill this in and return it

- Two roles answer: the **Auth owner** and the **product owner**. The people are to be named by
  whoever asks for this review; this document names nobody.
- Work on a copy of this file. Type your answer after the matching `Answer` line or receipt field name. Plain
  words are enough; nothing else in the file needs editing.
- Answer the questions marked for your role. Then fill one receipt per text you decide on.
- Decision is either `approved` or `change needed`. Write dates as `YYYY-MM-DD`. A text counts as
  approved only when both roles wrote `approved`, with name and date, and Tenant and scope are filled.
- Send the copy back to the person who asked you for the review. This repository is public, so agree
  with that person where the completed copy is kept before anyone adds names to it.

**Tenant** is the one customer organisation in OntOS whose e-mails the approval is for. **Scope** says
how much of that organisation it covers. Write one of:

- `tenant`: the text is prepared for the Tenant as a whole.
- `legal-entity:<uuid>`: it is prepared for one company (legal entity) inside the Tenant only.
  `<uuid>` stands for that company's identifier in OntOS, 36 characters of the form
  `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`.

Get the Tenant's identifier and any company identifier from the administrator of that Tenant in
OntOS, the person who will later prepare and activate the text. Do not guess them. If you do not have
them, leave the fields blank; blank means not approved.

## What you are asked to decide

For each of the six texts: approve it exactly as shown for a named Tenant and scope, or say what must
change. The content digest is a fingerprint of the exact text; you do not need to check it. Any change
of any character makes a new digest, so it is a new version that needs review again. Do not edit the
texts in this document; write the change into the receipt notes or an answer to a question below.

The content digest identifies the subject, the body and the placeholder declarations only. It does
**not** identify the message type, language, channel, Tenant or scope, so the receipt records those
next to it.

What an approval does not do:

- It does not switch anything on. A text is used only after an authorised administrator prepares and
  activates it as the Tenant's own revision.
- It does not choose the e-mail route, and it does not cover the direct route, which is the default and
  sends its own English texts from
  `commerce-customer-context/api/portal-auth/provider/transactional-email.ts`. The deployment declares
  the route in `COMMERCE_PORTAL_AUTH_EMAIL_ROUTE`; a credential never selects it (`email-route.ts`,
  [deployment entry](../../architecture/DEPLOYMENT.md#portal-auth-e-mail-route)).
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

All six use channel `email`. Czech is the language while no trusted recipient locale exists. None
exists today, so approving T2, T4 or T6 makes no English message reachable by itself
([language sources](../2348/2350.md#1-who-knows-the-recipients-language)).

## Facts the texts rely on

Read from the code at `6c5e2eaa7c` and again at `99656a3056` with the same result; not tested again for
this pack. The texts state no number. The
`reset-password` row, Q13 and Q17 were updated afterwards for the
[Portal Auth hardening](portal-auth-hardening.md), which changed no text or digest.

| Flow             | Valid for                                              | Use                                                                                                                                           | When a newer one is sent                                               |
| ---------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `verify-email`   | 15 minutes (`emailVerification.expiresInSeconds` 900)  | Spent by opening the link                                                                                                                     | Earlier links stop working                                             |
| `reset-password` | 15 minutes (`password.resetTokenExpiresInSeconds` 900) | Spent when a new password is submitted with it, not by opening it; a reset also ends the account's sessions and cancels its other reset links | Earlier unexpired links stay valid until one of them completes a reset |
| `otp`            | 10 minutes (`otpPeriodMinutes`)                        | Spent when used or after 5 failed attempts                                                                                                    | The newer code replaces the earlier one                                |

**Does the instruction match what the link does?** This has to be settled before T1 to T4 are approved
(Q16). Read at `99656a3056`:

| Texts  | The text tells the reader to          | What opening the link does in this repository                                                                                                                                                                  | Match                                                                                              |
| ------ | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| T1, T2 | confirm the address by using the link | Confirms the address and spends the link. The reader sees `{"outcome":"EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT"}`                                                                                            | The action matches; there is no page                                                               |
| T3, T4 | set a new password at the link        | Changes nothing. The reader sees `{"outcome":"PASSWORD_RESET_PENDING"}`. The reset request accepts only an e-mail address, so no page to continue to can be named; a new password needs a separate `POST` call | **No match** in this repository. The Auth owner has to name the page outside it, or the text waits |
| T5, T6 | use the code                          | No link                                                                                                                                                                                                        | Not affected                                                                                       |

The reference storefront in this repository has no reset or confirmation page either.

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

**Q1** (texts: all; for: Product)

No text says which service or company is writing (no "OntOS Commerce", no signature). The direct route texts do name OntOS Commerce. Is leaving it out intended?

Answer (Product):

**Q2** (texts: all; for: Auth, product)

"Valid for a limited time" gives no duration. Should the text state it? A stated number must then change whenever the setting changes.

Answer (Auth, product):

**Q3** (texts: T1, T3, T5; for: Product)

The Czech texts address one person with plural participles ("nežádali", "nepřihlašovali"). Standard formal address to one person uses the singular ("nežádal/a"). Is the plural form wanted?

Answer (Product):

**Q4** (texts: T1 to T4; for: Product)

The link is inserted as plain text, so the mail program decides whether it is clickable. Is that acceptable with "kliknutím na odkaz" and "using this link"?

Answer (Product):

**Q5** (texts: T1, T2; for: Auth)

"Nic se nestane" / "nothing will happen": the account already exists, unconfirmed, when this e-mail is sent. Is the sentence accurate enough?

Answer (Auth):

**Q6** (texts: T1, T2; for: Auth)

A repeated request for the confirmation e-mail goes through the same flow. Do "dokončení registrace" / "finish creating your account" fit every case in which it is sent?

Answer (Auth):

**Q7** (texts: T1, T2; for: Auth)

The reset texts say not to pass the link on; the confirmation texts do not. Is the difference intended?

Answer (Auth):

**Q8** (texts: T2, T4; for: Product)

English says "If you did not ask for this"; Czech names the registration or the password reset. Should English be as specific?

Answer (Product):

**Q9** (texts: T3; for: Product)

"Nové heslo nastavíte na tomto odkazu" reads unusually. Would "pomocí tohoto odkazu" be preferred?

Answer (Product):

**Q10** (texts: T3, T4; for: Auth, product)

A completed reset ends the account's sessions. Should the reader be told?

Answer (Auth, product):

**Q11** (texts: T5, T6; for: Auth)

"Do not share the code" is tied to the sentence for people who did not try to sign in. Should everyone who receives a code be told never to share it?

Answer (Auth):

**Q12** (texts: T5, T6; for: Auth)

For someone who did not try to sign in, is "ignore this e-mail" enough, or should it advise changing the password or contacting support? No support contact is decided.

Answer (Auth):

**Q13** (texts: T5, T6; for: Auth)

The texts call it a sign-in code. A person who is **already signed in** and has two-factor sign-in on can also request it (`/two-factor/send-otp` accepts that session; the code does not turn two-factor sign-in on, and a signed-in account without it is refused). "Sign-in code" and "if you did not try to sign in" may then be wrong. Must the texts cover this case?

Answer (Auth):

**Q14** (texts: T5, T6; for: Auth, product)

A newer code replaces the earlier one. Should the text say that only the latest code works?

Answer (Auth, product):

**Q15** (texts: all; for: Auth, product)

Is the approval meant for one Tenant and scope, or for every Tenant that later adopts the same digest? Each receipt holds one Tenant and scope; copy a receipt if more are meant.

Answer (Auth, product):

**Q16** (texts: T1 to T4; for: Auth)

The links answer with technical text only, and no page in this repository lets a reader set a new password (see "Read this first"). Is there a page elsewhere, for example a storefront, that these links lead to? If not, can T1 to T4 be approved before one exists?

Answer (Auth):

**Q17** (texts: T1 to T4; for: Auth, product)

A newer confirmation link cancels the earlier ones. A newer reset link does not; earlier ones stop working only when a reset is completed. Neither text says so. Is the difference intended, and should the texts mention it?

Answer (Auth, product):

## Does an approval given now still apply after D22?

**Yes for the text and digest.** D22 is merged (`24eeb00751`, 2026-12-07). Compared on 2026-12-25 at
`99656a3056`:

| Item                                                           | Result on `main`                                                                                                                                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `portal-auth-copy-draft.ts`                                    | Blob `e4bd9b7c48`, the one this pack was made from, so all subjects, bodies, placeholders and digests are the same                                                                   |
| Digests                                                        | Computed again from the texts by `tests/unit/portal-auth-copy-draft.test.ts`: passed                                                                                                 |
| Lifetimes and one-time code settings                           | 900 s, 900 s, 10 minutes and 5 attempts, as in the table above. `mfa/plugin.ts` is unchanged by D22 and since; `config.ts` changed after D22 in the way it is loaded, not in a value |
| Direct route texts (`transactional-email.ts`)                  | Unchanged by D22 and since (blob `ab1cd5074b`)                                                                                                                                       |
| What the links open, which newer link or code replaces earlier | As in the tables above                                                                                                                                                               |
| Route and sender                                               | Changed as the earlier comparison below says                                                                                                                                         |

Give the answers that rest on behaviour (Q5 to Q7 and Q10 to Q17) against `main`, not against `6c5e2eaa7c`.

### Earlier comparison, before the merge (2026-12-01)

Kept as recorded. Compared with
`feat/d22-messaging-adapter` at `b8168f5c4e` (2026-12-01, unmerged and still moving):

| Item                                                                                                    | Result                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `portal-auth-copy-draft.ts`                                                                             | Identical file (blob `e4bd9b7c48`), so all six subjects, bodies, placeholders and digests are the same                                                                                                               |
| Digest computation (`templateContentDigest`)                                                            | Identical                                                                                                                                                                                                            |
| The three message types: keys, revision 1, one required owner-rendered placeholder                      | Unchanged                                                                                                                                                                                                            |
| Auth lifetimes and one-time code settings (`config.ts`, `mfa/plugin.ts`)                                | Identical files                                                                                                                                                                                                      |
| Direct route texts (`transactional-email.ts`)                                                           | Identical file                                                                                                                                                                                                       |
| What the links open, link replacement, one-time code requests (recovery and `mfa` code, recovery store) | Unchanged                                                                                                                                                                                                            |
| How the route is chosen                                                                                 | **Changes**: the deployment declares it (`COMMERCE_PORTAL_AUTH_EMAIL_ROUTE`). Undeclared stays direct only while no relay credential is named and no Communications request exists; otherwise Auth e-mail is blocked |
| Sender on the Communications route                                                                      | **Changes**: D22 adds one; without provider settings it still sends nothing                                                                                                                                          |

The same copy file blob is also on `t3/no-verification-resend` (`ba99aba90e`),
`t3/acceptance-remaining-gaps` (`4b36a67cff`), `t3/invitation-production-chain` (`26ad31fe87`) and
`t3/release-and-callback-gaps` (`71e2ebdf31`). Uncommitted work was not inspected.

D22 changes things around the texts, not the texts: besides the route and the sender, it renders the
finished content in Communications, checks the content digest again before handoff, and changes which
source states stop a message. It adds two invitation texts to the same review script; they are not
part of this approval.

Before relying on this on a later commit, this must still print `e4bd9b7c48`:

```sh
git rev-parse --short=10 HEAD:app/verticals/communications/src/domain/catalog/portal-auth-copy-draft.ts
```

## Reproduce

From `app/verticals/communications`:

```sh
mise exec -- node scripts/review-portal-auth-copy-draft.mts
```

It is read-only and prints all six texts with their digests. At `99656a3056` the standard output has
SHA-256 `5207d0b66ccc389813cf4d5924c21b13f391cc49940fceb20cb04bad367743ff`. At `6c5e2eaa7c` it was
`57e42f367d3c87f1d8fa99a8e6f6420dae4dd71fac4d47eeccef1ce02dcca968`; the script has since also printed the
invitation texts, and the six digests are the same. With `--scope` and `--reason`
it also prints the six `prepare-template-revision` payloads.

The script prints the digests **stored** beside the texts; it does not compute them. The test
`tests/unit/portal-auth-copy-draft.test.ts` computes each digest from the text and fails if a stored
one differs:

```sh
mise exec -- pnpm exec rstest run tests/unit/portal-auth-copy-draft.test.ts --config rstest.config.ts
```

## Approval receipt (blank)

To be completed by the approvers themselves. A blank field means not approved. Filling this in does
not by itself change the code marker; that is part B of #1795.

### Receipt T1: `verify-email` / `cs`

- Version: 1
- Texts prepared at commit: `6c5e2eaa7c`
- Content digest: `ada39fc70e202e9916c91fe422f32dcbdc068dcdd951f5ad56906ffe4e1287e8`
- Message type: `commerce.customer-context.portal-auth.verify-email-message`
- Language and channel: `cs`, `email`
- Tenant:
- Scope (`tenant` or `legal-entity:<uuid>`):
- Auth owner, name:
- Auth owner, date:
- Auth owner, decision (`approved` or `change needed`):
- Product owner, name:
- Product owner, date:
- Product owner, decision (`approved` or `change needed`):
- Notes:

### Receipt T2: `verify-email` / `en`

- Version: 1
- Texts prepared at commit: `6c5e2eaa7c`
- Content digest: `6fbe6883420b43d53ac2399c77d5e0ee201b9bf7293f191f66a8c934d4eb4958`
- Message type: `commerce.customer-context.portal-auth.verify-email-message`
- Language and channel: `en`, `email`
- Tenant:
- Scope (`tenant` or `legal-entity:<uuid>`):
- Auth owner, name:
- Auth owner, date:
- Auth owner, decision (`approved` or `change needed`):
- Product owner, name:
- Product owner, date:
- Product owner, decision (`approved` or `change needed`):
- Notes:

### Receipt T3: `reset-password` / `cs`

- Version: 1
- Texts prepared at commit: `6c5e2eaa7c`
- Content digest: `bb39f96170d67022c55e29d1ced180a6bd9246bd999ed1805556862725333865`
- Message type: `commerce.customer-context.portal-auth.reset-password-message`
- Language and channel: `cs`, `email`
- Tenant:
- Scope (`tenant` or `legal-entity:<uuid>`):
- Auth owner, name:
- Auth owner, date:
- Auth owner, decision (`approved` or `change needed`):
- Product owner, name:
- Product owner, date:
- Product owner, decision (`approved` or `change needed`):
- Notes:

### Receipt T4: `reset-password` / `en`

- Version: 1
- Texts prepared at commit: `6c5e2eaa7c`
- Content digest: `c18accecd0fb28e2d147e17a69838a78cf757d2f67b5e51f96c6219757b5af9e`
- Message type: `commerce.customer-context.portal-auth.reset-password-message`
- Language and channel: `en`, `email`
- Tenant:
- Scope (`tenant` or `legal-entity:<uuid>`):
- Auth owner, name:
- Auth owner, date:
- Auth owner, decision (`approved` or `change needed`):
- Product owner, name:
- Product owner, date:
- Product owner, decision (`approved` or `change needed`):
- Notes:

### Receipt T5: `otp` / `cs`

- Version: 1
- Texts prepared at commit: `6c5e2eaa7c`
- Content digest: `cb1fe22a30445d22b0672dac10a7d8f1bff5eeddb99172613872fce3ca63039f`
- Message type: `commerce.customer-context.portal-auth.otp-message`
- Language and channel: `cs`, `email`
- Tenant:
- Scope (`tenant` or `legal-entity:<uuid>`):
- Auth owner, name:
- Auth owner, date:
- Auth owner, decision (`approved` or `change needed`):
- Product owner, name:
- Product owner, date:
- Product owner, decision (`approved` or `change needed`):
- Notes:

### Receipt T6: `otp` / `en`

- Version: 1
- Texts prepared at commit: `6c5e2eaa7c`
- Content digest: `bf195f673833fc7fd3216862a2836fe47533af8c1b5a56918f76d4ab737ee595`
- Message type: `commerce.customer-context.portal-auth.otp-message`
- Language and channel: `en`, `email`
- Tenant:
- Scope (`tenant` or `legal-entity:<uuid>`):
- Auth owner, name:
- Auth owner, date:
- Auth owner, decision (`approved` or `change needed`):
- Product owner, name:
- Product owner, date:
- Product owner, decision (`approved` or `change needed`):
- Notes:

## Commit references

The lane branches were rebased before the pull request, so the commits these runs were recorded on are not on it. Where the branch holds a patch-identical commit, the text above now cites that one. A run stays a run on the original commit.

| Recorded on  | On this branch                  | Subject                                                                                                        |
| ------------ | ------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `ba99aba90e` | none: no patch-identical commit | fix(commerce-customer-context): keep the send claim on a provider timeout and sanitize resend failures (#1616) |
| `26ad31fe87` | none: no patch-identical commit | fix(commerce-customer-context): refuse unusable and unreadable invitation contacts (#1405, #1663)              |
| `b8168f5c4e` | none: no patch-identical commit | test(communications): answer Privacy for the relay test's second recipient (#1618)                             |
| `4b36a67cff` | none: no patch-identical commit | test(communications): carry one Auth e-mail through the real worker host and HTTP path (#1619, #1678)          |
| `71e2ebdf31` | none: no patch-identical commit | test(communications): recover a lost answer and a crash through the webhook route across restarts (#1654)      |
