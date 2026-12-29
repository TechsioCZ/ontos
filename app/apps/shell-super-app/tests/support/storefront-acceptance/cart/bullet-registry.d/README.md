# Overlays of the bullet registry

`../bullet-registry.json` holds the 337 bullets of E29 Cart (#1906). A lane that changes the evidence, gaps or owner
rule of its own bullets writes **one file here** and leaves `bullet-registry.json` alone, so parallel lanes do not
conflict.

## Format

`<name>.json`, one JSON object keyed by bullet id; each value holds the fields of the bullet that it replaces:

```json
{
  "1997.B1": {
    "evidence": [{ "file": "tests/unit/x.test.ts", "kind": "tests", "name": "refuses", "suite": "cart-unit" }],
    "gaps": []
  },
  "1997.B2": {
    "acceptedByRule": {
      "reason": "A real payment provider is needed and is not to be asked for",
      "rule": "REAL_ACCESS_NOT_AVAILABLE"
    },
    "gaps": []
  }
}
```

- A field in the overlay **replaces** the whole field of the bullet (arrays are not appended); other fields stay.
- The result is decoded by the same schema as the registry and checked by `registryProblems`.
- Files apply in the order of their sorted names. `README.md` and non-`.json` files are ignored.
- An id that is not in the registry is an error. A bullet touched by two overlay files is an error. An overlay may not
  change an `id`.

## Owner rule (`acceptedByRule`)

Accepts a bullet that has no passing test for the part it names; it never covers a FAIL or a test that did not run.

| Field    | Meaning                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------ |
| `rule`   | `NO_TEST_POSSIBLE`, `OUT_OF_SCOPE_OWNER`, `APPROVAL_NOT_REQUIRED_BY_OWNER_RULE`, `REAL_ACCESS_NOT_AVAILABLE` |
| `reason` | Required, non-empty: what is not tested and why                                                              |
| `owner`  | Required for `OUT_OF_SCOPE_OWNER`: the other owner or epic                                                   |
| `issue`  | Optional: the issue of that owner or epic                                                                    |

`APPROVAL_NOT_REQUIRED_BY_OWNER_RULE` needs a bullet that names an approval (H1 to H8) in its evidence. Every such
bullet is listed in the table under "Accepted without a test (by owner rule)", never as proven.
