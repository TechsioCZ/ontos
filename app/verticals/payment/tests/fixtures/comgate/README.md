# Comgate fixtures

Shapes copied from the Comgate API documentation, read 2026-11-12. Values that identify a real shop were never
present; the `secret` is a fixture string, not a credential.

- `create-success.json`, `create-error.json`: https://apidoc.comgate.cz/en/api/rest/ ("create", response 201 example; error codes 1100-1500, 1309 incorrect amount).
- `status-paid.json`, `status-error.json`: https://apidoc.comgate.cz/en/api/rest/ ("status") and https://apidoc.comgate.cz/en/stavy-plateb.
- `result-ok.json`, `result-1400.json`: https://apidoc.comgate.cz/en/api/rest/ ("cancel" / "refund" `{code, message}`).
- `push.json`, `push.txt`: https://apidoc.comgate.cz/en/push-notifikace (REST v2 JSON and v1 urlencoded examples, verbatim).
- `transfer-list.json`, `single-transfer.json`: https://apidoc.comgate.cz/en/api/rest/ ("transferList" and "singleTransfer" 200 examples, verbatim).
- `statement-refund-row.json`: a singleTransfer row (documented field names) carrying the values of the first refund row ("Refundace ze dne 09.04.2026 14:48:30") of the official monthly gateway statement sample linked from https://help.comgate.eu/docs/en/payments-and-statements.md; the payer e-mail is replaced by the apidoc example address.

UNVERIFIED (statement): the sample is synthetic and has no `typ` column; whether singleTransfer JSON returns
refund rows, which `typ` they carry, whether `ID Comgate` on a refund row is the payment transId, and whether
the refund `refId` really appears in `ID od klienta` were not seen in a live statement.
