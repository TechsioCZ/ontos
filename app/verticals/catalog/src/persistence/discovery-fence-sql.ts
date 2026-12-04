/**
 * Rendered DDL of the Catalog discovery change fence (custom migration `discovery-change-fence`).
 *
 * A statement that really changes a discovery source row appends pending impact rows (`epoch` null)
 * in the same transaction as the fact: the old and the new Product key, or a shared-family marker
 * (`product_id` null). A row whose relevant columns are left equal by an UPDATE appends nothing;
 * a refreshed audit timestamp is not a relevant column.
 *
 * A child row is named through its head. The statement trigger first takes a share lock on that
 * head, which a move of the head to another Product cannot pass, so the Product recorded for the
 * child is still its Product when the child commits. Variants and Package Definitions cannot change
 * Product at all (identity triggers), so override lineage needs no lock.
 *
 * A SKU or GTIN assignment revision names, besides its own target, every Product of any revision of
 * the same code and the Product of the code head, all resolved through the code key in the same set
 * statement: an earlier target makes a code ambiguous or historical for the Product that holds it.
 *
 * The tenant epoch is taken at commit, like the `product_inventory_epochs` fence: a deferred
 * constraint trigger on the impact ledger advances `search_source_epochs` once per source statement
 * and stamps that statement's pending rows with the epoch and a fresh `impact_seq`. Pending rows
 * carry a sequence reservation taken at statement entry: all fenced relations and actions of one
 * command share it, while successive commands in one transaction do not. Ledger order is therefore commit order, then statement
 * order, and no tenant-wide lock is held while the transaction still takes row locks.
 * The two fences take their tenant rows in trigger-queue order; a transaction that settles them in
 * the opposite order of a concurrent one can be chosen as a deadlock victim at commit.
 *
 * A tenant without a write since installation has no epoch row. Its basis is the installation row
 * (the nil tenant key) at epoch zero: `search_source_basis` returns that incarnation, the first
 * settled statement copies it into the tenant row, and the restore rotation replaces it like any
 * other. So unchanged pre-install data and an empty tenant have a stable, rotatable incarnation.
 *
 * Future-effective edges are not stored: `search_source_next_boundary` reads the validity columns of
 * the source rows at the requested instant, so facts written before the fence was installed and
 * every later edge of one revision are seen without any write.
 *
 * Required shape of the stamp tables (owned by the schema migration):
 * `search_source_epochs (tenant_id primary key, incarnation uuid not null, epoch bigint not null)`
 * with no foreign key on `tenant_id` and an epoch check that admits zero (the installation row has
 * the nil key and epoch zero), and
 * `search_source_impacts (tenant_id, impact_seq bigint identity, epoch bigint null, family,
 * impact_kind, product_id null, statement_id bigint not null)` with primary key
 * `(tenant_id, impact_seq)`.
 *
 * The existing `product_inventory_epochs` fence is untouched.
 */
import type { CatalogDiscoveryFenceDependency } from './discovery-fence-dependencies.ts';
import { CATALOG_DISCOVERY_FENCE_DEPENDENCIES } from './discovery-fence-dependencies.ts';

export const CATALOG_DISCOVERY_FENCE_EPOCH_TABLE = 'search_source_epochs';
export const CATALOG_DISCOVERY_FENCE_IMPACT_TABLE = 'search_source_impacts';
export const CATALOG_DISCOVERY_FENCE_ADVANCE_FUNCTION = 'advance_search_source_epoch';
export const CATALOG_DISCOVERY_FENCE_ADVANCE_TRIGGER = 'catalog_search_source_impacts_settle';
export const CATALOG_DISCOVERY_FENCE_BOUNDARY_FUNCTION = 'search_source_next_boundary';
export const CATALOG_DISCOVERY_FENCE_RESTORE_FUNCTION = 'rotate_search_source_incarnation';
export const CATALOG_DISCOVERY_FENCE_BASIS_FUNCTION = 'search_source_basis';
/** Key of the installation row in the epoch table: the incarnation of every tenant at epoch zero. */
export const CATALOG_DISCOVERY_FENCE_INSTALLATION_TENANT = '00000000-0000-0000-0000-000000000000';
export const CATALOG_DISCOVERY_FENCE_STATEMENT_BREAKPOINT = '--> statement-breakpoint';

const OPERATIONS = ['insert', 'update', 'delete'] as const;
type FenceOperation = (typeof OPERATIONS)[number];

const DEPENDENCIES = CATALOG_DISCOVERY_FENCE_DEPENDENCIES;
const OLD_ROWS = 'old_rows';
const NEW_ROWS = 'new_rows';
const SRC = 'src';
const SAME = 'same';
const NO_ARGUMENTS = '';
const TENANT_ID = 'tenant_id';
const HEAD = 'head';
const INSTALLATION_KEY = `'${CATALOG_DISCOVERY_FENCE_INSTALLATION_TENANT}'::uuid`;
const SESSION_TENANT = `nullif(current_setting('ontos.tenant_id', true), '')::uuid`;
const DEFINER_HEADER = `LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp`;

const quoted = (name: string) => `"${name}"`;
const qualified = (name: string) => `"catalog".${quoted(name)}`;
const column = (alias: string, name: string) => `${alias}.${quoted(name)}`;
const source = (name: string) => column(SRC, name);

const EPOCHS = qualified(CATALOG_DISCOVERY_FENCE_EPOCH_TABLE);
const IMPACTS = qualified(CATALOG_DISCOVERY_FENCE_IMPACT_TABLE);
const FRAME_TABLE = 'search_source_statement_frames';
const FRAMES = `pg_temp.${quoted(FRAME_TABLE)}`;
const RESERVATIONS = qualified('search_source_impacts_impact_seq_seq');
const ENTER_FUNCTION = 'enter_search_source_statement';
const REJECT_TRUNCATE_FUNCTION = 'reject_search_source_truncate';
const TRUNCATE_TABLES = [
  ...DEPENDENCIES.map(({ table }) => table),
  'discovery_localized_label_revisions',
  'discovery_unit_binding_revisions',
].toSorted();
const FRAME_SCOPE = `frame."trigger_depth" = pg_trigger_depth() AND frame."caller_context" = v_caller`;
const EVENT_MATCH = `frame."relation_id" = TG_RELID AND frame."operation" = TG_OP`;
// Skip the diagnostics routine's own frame. Trigger depth separates trigger-invoked DML, and the
// remaining call stack separates DML entered through SQL or PL/pgSQL functions in expressions.
const CAPTURE_CALLER = `GET DIAGNOSTICS v_caller = PG_CONTEXT;
  v_caller := coalesce(substr(v_caller, nullif(strpos(v_caller, chr(10)), 0) + 1), '');`;
const VALUE_ITEMS = qualified('attribute_value_items');
const VALUE_SETS = qualified('attribute_value_sets');

// Catalog's only cascading source FK is the value-set/item DELETE. PostgreSQL's native RI
// trigger executes a DELETE FROM ONLY via SPI without a separate AFTER query level. The SPI
// frame immediately over the initiating caller distinguishes that action from user-function DML.
// Match the SQL text, not the localized punctuation surrounding it in PG_CONTEXT.
const reserveCascadeSql = `IF TG_RELID = '${VALUE_ITEMS}'::regclass AND TG_OP = 'DELETE'
    AND strpos(split_part(v_caller, chr(10), 1), 'DELETE FROM ONLY ${VALUE_ITEMS} WHERE ') > 0
  THEN
    SELECT max(frame."statement_id") INTO v_statement_id FROM ${FRAMES} AS frame
    WHERE frame."relation_id" = '${VALUE_SETS}'::regclass AND frame."operation" = 'DELETE'
      AND frame."trigger_depth" = pg_trigger_depth() - 1
      AND frame."caller_context" = coalesce(substr(v_caller, nullif(strpos(v_caller, chr(10)), 0) + 1), '');
  END IF;`;

// The runtime login has TEMPORARY: never use a same-name session object unless the definer owns
// it. Only this routine creates the owner-private frame table, which is empty between transactions.
const ensureFrameTableSql = `SELECT c.relowner = current_user::regrole AND c.relpersistence = 't' AND c.relkind = 'r'
  INTO v_owned FROM pg_class AS c
  WHERE c.relnamespace = pg_my_temp_schema() AND c.relname = '${FRAME_TABLE}';
  IF NOT FOUND THEN
    CREATE TEMP TABLE ${FRAMES} (
      "relation_id" oid NOT NULL,
      "trigger_depth" integer NOT NULL,
      "caller_context" text NOT NULL,
      "operation" text NOT NULL,
      "statement_id" bigint NOT NULL,
      PRIMARY KEY ("statement_id", "relation_id", "operation")
    ) ON COMMIT DELETE ROWS;
    REVOKE ALL ON TABLE ${FRAMES} FROM PUBLIC, ontos_runtime;
  ELSIF NOT v_owned THEN
    RAISE EXCEPTION 'Catalog discovery statement frame table has an unexpected owner or kind';
  END IF;`;

const enterFunctionSql = `CREATE FUNCTION ${qualified(ENTER_FUNCTION)}()
RETURNS trigger
${DEFINER_HEADER}
AS $function$
DECLARE
  v_caller text;
  v_owned boolean;
  v_statement_id bigint;
BEGIN
  ${ensureFrameTableSql}
  ${CAPTURE_CALLER}
  -- Join the active command in this scope across relations (writable CTEs) and actions
  -- (upsert or MERGE). Relation and operation distinguish individual trigger events only.
  -- Each AFTER event consumes its own frame even with empty transitions, so the next
  -- command in this scope starts with no reservation.
  SELECT max(frame."statement_id") INTO v_statement_id FROM ${FRAMES} AS frame
    WHERE ${FRAME_SCOPE};
  IF v_statement_id IS NULL THEN
    ${reserveCascadeSql}
  END IF;
  IF v_statement_id IS NULL THEN
    v_statement_id := nextval('${RESERVATIONS}'::regclass);
  END IF;
  INSERT INTO ${FRAMES} ("relation_id", "trigger_depth", "caller_context", "operation", "statement_id")
  VALUES (TG_RELID, pg_trigger_depth(), v_caller, TG_OP, v_statement_id)
  -- PostgreSQL coalesces queued statement events for the same relation and operation within
  -- one query level, including multiple RI deletes. Nested commands have distinct IDs.
  ON CONFLICT ("statement_id", "relation_id", "operation") DO NOTHING;
  RETURN NULL;
END;
$function$;`;

const rejectTruncateSql = `CREATE FUNCTION ${qualified(REJECT_TRUNCATE_FUNCTION)}()
RETURNS trigger
${DEFINER_HEADER}
AS $function$
BEGIN
  RAISE EXCEPTION 'Catalog discovery source tables cannot be truncated' USING ERRCODE = '0A000';
END;
$function$;`;

const enterTriggerSql = (table: string) => `CREATE TRIGGER "catalog_search_source_enter"
BEFORE INSERT OR UPDATE OR DELETE ON ${qualified(table)}
FOR EACH STATEMENT EXECUTE FUNCTION ${qualified(ENTER_FUNCTION)}();`;

const truncateTriggerSql = (table: string) => `CREATE TRIGGER "catalog_search_source_reject_truncate"
BEFORE TRUNCATE ON ${qualified(table)}
FOR EACH STATEMENT EXECUTE FUNCTION ${qualified(REJECT_TRUNCATE_FUNCTION)}();`;

export const catalogDiscoveryFenceFunctionName = (table: string) => `fence_search_source_${table}`;
export const catalogDiscoveryFenceTriggerName = (table: string, operation: FenceOperation) =>
  `catalog_${table}_source_${operation}`;

const lineageJoin = (alias: string, table: string, key: string, sourceKey: string, condition = '') =>
  `\n    LEFT JOIN ${qualified(table)} AS ${alias} ON ${alias}."tenant_id" = src."tenant_id" AND ${column(alias, key)} = ${source(sourceKey)}${condition}`;

const VARIANT_LINEAGE = lineageJoin(
  'variant',
  'product_variants',
  'variant_id',
  'target_id',
  ' AND src."target_kind" = \'VARIANT\'',
);
const PACKAGE_LINEAGE = lineageJoin(
  'package',
  'package_definitions',
  'package_definition_id',
  'target_id',
  ' AND src."target_kind" = \'PACKAGE_DEFINITION\'',
);

const NAMED = 'named';
const HISTORY = 'history';
const PRODUCT_ID = 'product_id';

/**
 * Every Product a code revision can affect, resolved through the code key in one set: the row's
 * own target, every revision of the same code (the table itself, own rows included) and the head.
 */
const codeHistoryJoin = (table: string, head: string, key: string) => {
  const sameCode = (alias: string) =>
    `${alias}."tenant_id" = src."tenant_id" AND ${column(alias, key)} = ${source(key)}`;
  return `\n    CROSS JOIN LATERAL (
      SELECT ${source(PRODUCT_ID)}
      UNION
      SELECT ${column(HISTORY, PRODUCT_ID)} FROM ${qualified(table)} AS ${HISTORY}
      WHERE ${sameCode(HISTORY)}
      UNION
      SELECT ${column(HEAD, PRODUCT_ID)} FROM ${qualified(head)} AS ${HEAD}
      WHERE ${sameCode(HEAD)}
    ) AS ${NAMED} (${quoted(PRODUCT_ID)})`;
};

const parentSql = (dependency: CatalogDiscoveryFenceDependency) => {
  const { parent } = dependency;
  if (parent.kind === 'PRODUCT_COLUMN') {
    return { joins: '', product: 'src."product_id"' };
  }
  if (parent.kind === 'CODE_HISTORY') {
    return {
      joins: codeHistoryJoin(dependency.table, parent.table, parent.keyColumn),
      product: column(NAMED, PRODUCT_ID),
    };
  }
  if (parent.kind === 'PARENT_HEAD') {
    return {
      joins: lineageJoin(HEAD, parent.table, parent.keyColumn, parent.keyColumn),
      product: column(HEAD, 'product_id'),
    };
  }
  if (parent.kind === 'OVERRIDE_TARGET') {
    return {
      joins: VARIANT_LINEAGE + PACKAGE_LINEAGE,
      product: `CASE src."target_kind" WHEN 'PRODUCT' THEN src."target_id" WHEN 'VARIANT' THEN variant."product_id" ELSE package."product_id" END`,
    };
  }
  return { joins: '', product: 'NULL::uuid' };
};

/**
 * What makes two images of a row equal for discovery: the guard columns, or the whole row without
 * its audit columns.
 */
const image = (dependency: CatalogDiscoveryFenceDependency, alias: string) => {
  if (dependency.guardColumns.length > 0) {
    return `jsonb_build_array(${[TENANT_ID, ...dependency.guardColumns].map((name) => column(alias, name)).join(', ')})`;
  }
  const whole = `to_jsonb(${alias})`;
  if (dependency.auditColumns.length === 0) {
    return whole;
  }
  const audit = dependency.auditColumns.map((name) => `'${name}'`).join(', ');
  return `(${whole} - ARRAY[${audit}]::text[])`;
};

/**
 * Share lock on the heads of the touched child rows, in key order. It conflicts with every update
 * and delete of the head by another transaction until this one ends, so the lineage read below it
 * is the lineage at commit. A concurrent uncommitted move is waited for and then read as moved.
 * A code revision locks its code head the same way; the code writers already hold that head for
 * update, so successive revisions of one code are serialized and each reads the earlier ones.
 */
const lineageLockSql = (dependency: CatalogDiscoveryFenceDependency, transitions: readonly string[]) => {
  const { parent } = dependency;
  if (parent.kind !== 'PARENT_HEAD' && parent.kind !== 'CODE_HISTORY') {
    return '';
  }
  const key = column(HEAD, parent.keyColumn);
  const touched = transitions
    .map(
      (transition) =>
        `EXISTS (SELECT 1 FROM ${transition} AS src WHERE src."tenant_id" = head."tenant_id" AND ${source(parent.keyColumn)} = ${key})`,
    )
    .join('\n    OR ');
  return `PERFORM 1 FROM ${qualified(parent.table)} AS head
  WHERE ${touched}
  ORDER BY head."tenant_id", ${key}
  FOR SHARE OF head;
  `;
};

/** The rows of one transition table, optionally without the rows whose image the other one repeats. */
const changedSelect = (dependency: CatalogDiscoveryFenceDependency, transition: string, unchangedIn?: string) => {
  const { joins, product } = parentSql(dependency);
  const rows = `SELECT src."tenant_id" AS "tenant_id", ${product} AS "product_id"\n    FROM ${transition} AS src${joins}`;
  return unchangedIn === undefined
    ? rows
    : `${rows}\n    WHERE NOT EXISTS (SELECT 1 FROM ${unchangedIn} AS same WHERE ${image(dependency, SAME)} = ${image(dependency, SRC)})`;
};

/** Pending impact rows of one statement: one per touched Product (or one shared marker) and tenant. */
const recordSql = (
  dependency: CatalogDiscoveryFenceDependency,
  selects: readonly string[],
) => `INSERT INTO ${IMPACTS} ("tenant_id", "family", "impact_kind", "product_id", "statement_id")
  SELECT DISTINCT changed."tenant_id", '${dependency.family}',
    CASE WHEN changed."product_id" IS NULL THEN 'SHARED_FAMILY' ELSE 'PRODUCT' END,
    changed."product_id", v_statement_id
  FROM (
    ${selects.join('\n    UNION ALL\n    ')}
  ) AS changed;`;

const triggerFunctionSql = (
  dependency: CatalogDiscoveryFenceDependency,
) => `CREATE FUNCTION ${qualified(catalogDiscoveryFenceFunctionName(dependency.table))}()
RETURNS trigger
${DEFINER_HEADER}
AS $function$
DECLARE
  v_statement_id bigint;
BEGIN
  -- Independent nested SQL finishes its AFTER events before the outer command resumes.
  -- Native RI events can instead be delivered after unwinding the SPI and RI frames.
  DELETE FROM ${FRAMES} AS frame
  WHERE ${EVENT_MATCH}
    AND frame."statement_id" = (
      SELECT max(frame."statement_id") FROM ${FRAMES} AS frame
      WHERE ${EVENT_MATCH}
    )
  RETURNING frame."statement_id" INTO STRICT v_statement_id;
  IF TG_OP = 'INSERT' THEN
  ${lineageLockSql(dependency, [NEW_ROWS])}${recordSql(dependency, [changedSelect(dependency, NEW_ROWS)])}
  ELSIF TG_OP = 'DELETE' THEN
  ${lineageLockSql(dependency, [OLD_ROWS])}${recordSql(dependency, [changedSelect(dependency, OLD_ROWS)])}
  ELSE
  ${lineageLockSql(dependency, [OLD_ROWS, NEW_ROWS])}${recordSql(dependency, [
    changedSelect(dependency, OLD_ROWS, NEW_ROWS),
    changedSelect(dependency, NEW_ROWS, OLD_ROWS),
  ])}
  END IF;
  RETURN NULL;
END;
$function$;`;

const revokePublicSql = (name: string, signature: string) =>
  `REVOKE ALL ON FUNCTION ${qualified(name)}(${signature}) FROM PUBLIC;`;

const TRANSITION_CLAUSE = {
  delete: `OLD TABLE AS ${OLD_ROWS}`,
  insert: `NEW TABLE AS ${NEW_ROWS}`,
  update: `OLD TABLE AS ${OLD_ROWS} NEW TABLE AS ${NEW_ROWS}`,
} as const satisfies Record<FenceOperation, string>;

/** Transition tables allow one event per trigger, hence three triggers per table. */
const triggerSql = (
  table: string,
  operation: FenceOperation,
) => `CREATE TRIGGER ${quoted(catalogDiscoveryFenceTriggerName(table, operation))}
AFTER ${operation.toUpperCase()} ON ${qualified(table)}
REFERENCING ${TRANSITION_CLAUSE[operation]}
FOR EACH STATEMENT EXECUTE FUNCTION ${qualified(catalogDiscoveryFenceFunctionName(table))}();`;

const lockSql = `-- Drain prior writers of every source table before the fence becomes the boundary. Tenants start at
-- epoch zero (no epoch row) on the installation incarnation. Nothing is backfilled: future-effective edges are read from the source
-- rows themselves, so the ones that already exist are seen.
LOCK TABLE ${TRUNCATE_TABLES.map(qualified).join(',\n  ')}
IN SHARE ROW EXCLUSIVE MODE;`;

const stampTables = [CATALOG_DISCOVERY_FENCE_EPOCH_TABLE, CATALOG_DISCOVERY_FENCE_IMPACT_TABLE] as const;

const installationSql = `-- The incarnation of every tenant that has no epoch row yet: data that existed before the fence and
-- tenants that are still empty read it at epoch zero. It is one row, so the restore rotation and
-- the stamp privileges cover it like any tenant row; tenant RLS hides it from the runtime role.
INSERT INTO ${EPOCHS} ("tenant_id", "incarnation", "epoch")
VALUES (${INSTALLATION_KEY}, gen_random_uuid(), 0);`;

const advanceFunctionSql = `-- The only writer of the tenant source epoch and of ledger positions. It runs at commit for every
-- pending impact row; the first event settles all pending rows of the tenant, one epoch per source
-- statement in statement order, and the rest find none. The first epoch of a tenant keeps the
-- installation incarnation its epoch-zero readers saw; without that row the transaction fails.
CREATE FUNCTION ${qualified(CATALOG_DISCOVERY_FENCE_ADVANCE_FUNCTION)}()
RETURNS trigger
${DEFINER_HEADER}
AS $function$
DECLARE
  v_statement bigint;
  v_epoch bigint;
BEGIN
  FOR v_statement IN
    SELECT DISTINCT pending."statement_id" FROM ${IMPACTS} AS pending
    WHERE pending."tenant_id" = NEW."tenant_id" AND pending."epoch" IS NULL
    ORDER BY pending."statement_id"
  LOOP
    -- An immediate settlement may already have stamped another action of this statement. In that case
    -- the tenant epoch lock is still held by this transaction; reuse the existing epoch.
    SELECT settled."epoch" INTO v_epoch FROM ${IMPACTS} AS settled
    WHERE settled."tenant_id" = NEW."tenant_id" AND settled."statement_id" = v_statement
      AND settled."epoch" IS NOT NULL
    LIMIT 1;
    IF NOT FOUND THEN
      INSERT INTO ${EPOCHS} AS stamp ("tenant_id", "incarnation", "epoch")
      VALUES (
        NEW."tenant_id",
        (SELECT installation."incarnation" FROM ${EPOCHS} AS installation
          WHERE installation."tenant_id" = ${INSTALLATION_KEY}),
        1
      )
      ON CONFLICT ("tenant_id") DO UPDATE SET "epoch" = stamp."epoch" + 1
      RETURNING stamp."epoch" INTO v_epoch;
    END IF;
    UPDATE ${IMPACTS} AS pending
    SET "epoch" = v_epoch, "impact_seq" = DEFAULT
    WHERE pending."tenant_id" = NEW."tenant_id" AND pending."epoch" IS NULL
      AND pending."statement_id" = v_statement;
  END LOOP;
  RETURN NULL;
END;
$function$;`;

const advanceTriggerSql = `-- The source change, its impact rows and the epoch become visible in the same commit, or none does.
-- The tenant row lock is taken at commit and held until settlement. SET CONSTRAINTS IMMEDIATE may
-- acquire it earlier, so this is not a promise of an always-short critical section.
CREATE CONSTRAINT TRIGGER ${quoted(CATALOG_DISCOVERY_FENCE_ADVANCE_TRIGGER)}
AFTER INSERT ON ${IMPACTS}
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN (NEW."epoch" IS NULL)
EXECUTE FUNCTION ${qualified(CATALOG_DISCOVERY_FENCE_ADVANCE_FUNCTION)}();`;

const restoreFunctionSql = `-- Restore transition. A restored database repeats epochs it has already issued for other facts, so
-- the operator runs this as the owner role after every restore and before Catalog serves again:
-- every restored row gets a new incarnation and no earlier (incarnation, epoch) pair can recur.
-- The installation row is rotated with the tenant rows, so a tenant restored without an epoch row
-- reads, and later keeps, the rotated installation incarnation.
CREATE FUNCTION ${qualified(CATALOG_DISCOVERY_FENCE_RESTORE_FUNCTION)}()
RETURNS bigint
${DEFINER_HEADER}
AS $function$
DECLARE
  v_rotated bigint;
BEGIN
  UPDATE ${EPOCHS} SET "incarnation" = gen_random_uuid();
  GET DIAGNOSTICS v_rotated = ROW_COUNT;
  RETURN v_rotated;
END;
$function$;`;

const basisFunctionSql = `-- The source basis of the session tenant: its own stamp, or the installation incarnation at epoch
-- zero while it has none. Definer rights are needed for the installation row only; the tenant is
-- taken from the session scope, never from an argument, so no other tenant's stamp can be read.
CREATE FUNCTION ${qualified(CATALOG_DISCOVERY_FENCE_BASIS_FUNCTION)}()
RETURNS TABLE ("incarnation" uuid, "epoch" bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT coalesce(own."incarnation", installation."incarnation"), coalesce(own."epoch", 0)
  FROM ${EPOCHS} AS installation
  LEFT JOIN ${EPOCHS} AS own ON own."tenant_id" = ${SESSION_TENANT}
  WHERE installation."tenant_id" = ${INSTALLATION_KEY}
    AND ${SESSION_TENANT} IS NOT NULL;
$function$;`;

const edgeSelect = (table: string, name: string) =>
  `SELECT min(${source(name)}) AS "edge" FROM ${qualified(table)} AS src\n    WHERE src."tenant_id" = p_tenant_id AND ${source(name)} > p_after`;

const boundaryFunctionSql = `-- Nearest future-effective edge of any source row after the given instant: a clock crossing
-- invalidates without any write. Read from the authoritative rows, as the caller under tenant RLS.
CREATE FUNCTION ${qualified(CATALOG_DISCOVERY_FENCE_BOUNDARY_FUNCTION)}(p_tenant_id uuid, p_after timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT min(edges."edge")
  FROM (
    ${DEPENDENCIES.flatMap((dependency) =>
      dependency.boundaryColumns.map((name) => edgeSelect(dependency.table, name)),
    ).join('\n    UNION ALL\n    ')}
  ) AS edges;
$function$;`;

const BOUNDARY_SIGNATURE = 'uuid, timestamptz';

const grantExecuteSql = (name: string, signature: string) =>
  `GRANT EXECUTE ON FUNCTION ${qualified(name)}(${signature}) TO ontos_runtime;`;

const stampPrivilegeSql = (table: string) => [
  `ALTER TABLE ${qualified(table)} FORCE ROW LEVEL SECURITY;`,
  `-- Runtime reads the stamps; only the fence functions write them.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE ${qualified(table)} FROM PUBLIC, ontos_runtime;`,
  `GRANT SELECT ON TABLE ${qualified(table)} TO ontos_runtime;`,
];

/** Statements of the custom migration, in execution order. Rendered only from the closed Catalog map. */
export const catalogDiscoveryFenceStatements = (): readonly string[] => [
  lockSql,
  installationSql,
  ...stampTables.flatMap(stampPrivilegeSql),
  `REVOKE ALL ON SEQUENCE ${RESERVATIONS} FROM PUBLIC, ontos_runtime;`,
  enterFunctionSql,
  revokePublicSql(ENTER_FUNCTION, NO_ARGUMENTS),
  rejectTruncateSql,
  revokePublicSql(REJECT_TRUNCATE_FUNCTION, NO_ARGUMENTS),
  ...TRUNCATE_TABLES.map(truncateTriggerSql),
  advanceFunctionSql,
  revokePublicSql(CATALOG_DISCOVERY_FENCE_ADVANCE_FUNCTION, NO_ARGUMENTS),
  advanceTriggerSql,
  restoreFunctionSql,
  revokePublicSql(CATALOG_DISCOVERY_FENCE_RESTORE_FUNCTION, NO_ARGUMENTS),
  basisFunctionSql,
  revokePublicSql(CATALOG_DISCOVERY_FENCE_BASIS_FUNCTION, NO_ARGUMENTS),
  grantExecuteSql(CATALOG_DISCOVERY_FENCE_BASIS_FUNCTION, NO_ARGUMENTS),
  boundaryFunctionSql,
  revokePublicSql(CATALOG_DISCOVERY_FENCE_BOUNDARY_FUNCTION, BOUNDARY_SIGNATURE),
  grantExecuteSql(CATALOG_DISCOVERY_FENCE_BOUNDARY_FUNCTION, BOUNDARY_SIGNATURE),
  ...DEPENDENCIES.flatMap((dependency) => [
    triggerFunctionSql(dependency),
    revokePublicSql(catalogDiscoveryFenceFunctionName(dependency.table), NO_ARGUMENTS),
    enterTriggerSql(dependency.table),
    ...OPERATIONS.map((operation) => triggerSql(dependency.table, operation)),
  ]),
];

/** The body to paste under the header line of the generated `--custom` migration. */
export const catalogDiscoveryFenceMigrationSql = (): string =>
  catalogDiscoveryFenceStatements().join(`\n${CATALOG_DISCOVERY_FENCE_STATEMENT_BREAKPOINT}\n`);
