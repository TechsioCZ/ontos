// Run from app with the repo's Node and PostgreSQL 18 tools on PATH. Never connects to a server.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paymentAllowsErpExport } from "../../../app/verticals/merchandise/shared/domain/erp-export-payment.ts";
import { paymentAllowsErpExportSql } from "../../../app/verticals/merchandise/src/services/erp-export-payment.ts";
import {
  StorefrontPaymentMethodSchema,
  StorefrontPaymentProviderSchema,
  OrderPaymentStatusSchema,
} from "../../../app/packages/merchandise-storefront-contracts/src/domain/merchandise-model.ts";

const app = createRequire(new URL("../../../app/package.json", import.meta.url));
const { PgDialect } = app("drizzle-orm/pg-core");
const { sql } = app("drizzle-orm");
/** @satisfies {import("node:child_process").ExecFileSyncOptionsWithStringEncoding} */
const offline = { env: { PATH: process.env["PATH"], LC_ALL: "C" }, encoding: "utf8" };
for (const tool of ["postgres", "initdb"]) {
  const version = execFileSync(tool, ["--version"], offline);
  if (!version.includes("PostgreSQL) 18.")) throw new Error(`Expected PostgreSQL 18: ${version}`);
}

// Expected decisions are specified by accepted input classes, not the implementation's RegExp.
/** @type {[string | undefined, boolean][]} */
const references = [
  [undefined, false],
  ["", false],
  [" ", false],
  ["CG 1", false],
  ["Ř", false],
  ["a".repeat(65), false],
  ["0", true],
  ["CG9.a_~-".repeat(8), true],
];
/** @type {{ document: { payment?: Parameters<typeof paymentAllowsErpExport>[0] }, expected: boolean }[]} */
const cases = [{ document: {}, expected: true }];
for (const method of StorefrontPaymentMethodSchema.literals) {
  for (const status of [undefined, ...OrderPaymentStatusSchema.literals]) {
    for (const provider of [undefined, ...StorefrontPaymentProviderSchema.literals]) {
      for (const [providerRef, valid] of references) {
        const payment = {
          method,
          ...(status === undefined ? {} : { status }),
          ...(provider === undefined ? {} : { provider }),
          ...(providerRef === undefined ? {} : { providerRef }),
          label: "Synthetic",
          priceMinor: 0,
        };
        const offlineMethod = [
          "CASH_AT_STORE",
          "CASH_ON_DELIVERY",
          "BANK_TRANSFER_ADVANCE",
        ].includes(method);
        const settledCard =
          method === "ONLINE_GATEWAY" && status === "PAID" && provider === "COMGATE" && valid;
        cases.push({ document: { payment }, expected: offlineMethod || settledCard });
      }
    }
  }
}
const bad = cases.find(
  ({ document, expected }) => paymentAllowsErpExport(document.payment) !== expected,
);
if (bad) throw new Error(`Owner decision differs: ${JSON.stringify(bad)}`);
const predicate = paymentAllowsErpExportSql(sql`document`);
const proof = sql`with cases as (
    select * from jsonb_to_recordset(${JSON.stringify(cases)}::jsonb) as inputs(document jsonb, expected boolean)
  ), checked as (select *, ${predicate} as actual from cases)
  select 'checked:' || count(*) || ':first-difference:' || coalesce(
    (select row_to_json(witness)::text from (select * from checked where actual is distinct from expected limit 1) witness),
    'none') as proof from checked`;
const compiled = new PgDialect().sqlToQuery(proof.inlineParams());
if (compiled.params.length) throw new Error("Unbound proof inputs");
const dir = mkdtempSync(join(tmpdir(), "akros-erp-proof-"));
try {
  execFileSync(
    "initdb",
    ["-D", dir, "--no-sync", "--encoding=UTF8", "--auth-local=peer", "--auth-host=reject"],
    offline,
  );
  const output = execFileSync("postgres", ["--single", "-j", "-D", dir, "postgres"], {
    ...offline,
    input: `${compiled.sql};\n\n`,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (!output.includes(`checked:${cases.length}:first-difference:none`)) {
    throw new Error(
      `PostgreSQL proof failed: ${output.split("\n").find((line) => line.includes("first-difference:")) ?? "no proof result"}`,
    );
  }
  console.log(
    `PASS: ${cases.length} stored payment cases, owner and PostgreSQL export predicate agree with the specification.`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
