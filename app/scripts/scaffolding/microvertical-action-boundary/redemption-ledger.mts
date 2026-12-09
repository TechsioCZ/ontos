import type {
  AlterTableCmd,
  ColumnDef,
  Constraint,
  FunctionParameter,
  GrantStmt,
  Node,
  ObjectWithArgs,
  RangeVar,
  TypeName,
} from 'libpg-query';

/**
 * The redemption ledger and its owner sweep routine as the ordered migrations leave them at their head. Every
 * top-level statement is replayed in migration order: a later drop, rename, schema move, replacement, constraint
 * change or grant changes the head, and a statement that names these objects in a way the replay cannot resolve
 * refuses the history instead of guessing.
 */

export const REDEMPTION_LEDGER_TABLE = 'gateway_assertion_redemptions';
export const REDEMPTION_SWEEP_ROUTINE = 'sweep_expired_gateway_assertion_redemptions';
/** The one nonce identity every redemption conflicts on; the database must enforce it. */
export const REDEMPTION_IDENTITY_COLUMNS: readonly string[] = ['issuer', 'audience', 'jti'];
/** The columns one redemption inserts, which a direct sweep also reads. */
export const REDEMPTION_INSERT_COLUMNS: readonly string[] = ['audience', 'expires_at', 'issuer', 'jti'];
/** The vetted owner sweep routine: (retention_seconds double precision, batch_size integer) RETURNS integer. */
export const SWEEP_ROUTINE_ARGUMENT_TYPES: readonly string[] = ['float8', 'int4'];
const SWEEP_ROUTINE_RETURN = 'int4';
export const SWEEP_ROUTINE_SIGNATURE = `${REDEMPTION_SWEEP_ROUTINE}(double precision, integer) RETURNS integer`;

const PUBLIC_GRANTEE = 'public';
const PUBLIC_SCHEMA = 'public';
const DELETE_PRIVILEGE = 'delete';
const EXECUTE_PRIVILEGE = 'execute';
const INSERT_PRIVILEGE = 'insert';
const SELECT_PRIVILEGE = 'select';
const UPDATE_PRIVILEGE = 'update';
const USAGE_PRIVILEGE = 'usage';
const SCHEMA_PRIVILEGES: readonly string[] = ['create', USAGE_PRIVILEGE];
const REFERENCES_PRIVILEGE = 'references';
const TABLE_PRIVILEGES: readonly string[] = [
  DELETE_PRIVILEGE,
  INSERT_PRIVILEGE,
  'maintain',
  REFERENCES_PRIVILEGE,
  SELECT_PRIVILEGE,
  'trigger',
  'truncate',
  UPDATE_PRIVILEGE,
];
const COLUMN_PRIVILEGES: readonly string[] = [
  INSERT_PRIVILEGE,
  REFERENCES_PRIVILEGE,
  SELECT_PRIVILEGE,
  UPDATE_PRIVILEGE,
];
const TABLES_OBJECT = 'tables';
const FUNCTIONS_OBJECT = 'functions';
const ALL_SCHEMAS = '';
const OBJECT_TABLE = 'OBJECT_TABLE';
const OBJECT_FUNCTION = 'OBJECT_FUNCTION';
const OBJECT_ROUTINE = 'OBJECT_ROUTINE';
const OBJECT_SCHEMA = 'OBJECT_SCHEMA';
const CONSTR_PRIMARY = 'CONSTR_PRIMARY';
const CONSTR_UNIQUE = 'CONSTR_UNIQUE';
const CONSTR_NOTNULL = 'CONSTR_NOTNULL';

type DefaultObject = typeof FUNCTIONS_OBJECT | typeof TABLES_OBJECT;

/** One grantee's privileges on one table: table-wide privileges, and column privileges by privilege. */
export interface TablePrivileges {
  readonly columns: Map<string, Set<string>>;
  readonly table: Set<string>;
}

interface LedgerArbiter {
  readonly columns: readonly string[];
  readonly name: string;
}

interface LedgerColumn {
  notNull: boolean;
}

/** The ledger at the migration head. */
export interface LedgerTable {
  readonly arbiters: LedgerArbiter[];
  readonly columns: Map<string, LedgerColumn>;
  readonly grants: Map<string, TablePrivileges>;
  /** The names of the ledger's indexes that are not arbiters: non-unique, partial or expression indexes. */
  readonly indexes: Set<string>;
  schema: string;
}

/** One routine named like the sweep routine at the migration head. */
export interface SweepRoutine {
  readonly arguments: readonly string[];
  readonly execute: Set<string>;
  returns: string;
  schema: string;
  securityDefiner: boolean;
}

/** Default privileges by object kind, scope (one schema, or every schema) and grantee. */
type DefaultPrivileges = Map<DefaultObject, Map<string, Map<string, Set<string>>>>;

/** The migration head of the two objects the redemption runtime depends on. */
export interface RedemptionMigrationHead {
  readonly defaults: DefaultPrivileges;
  readonly ledgers: LedgerTable[];
  readonly routines: SweepRoutine[];
  /** The grantees holding USAGE on each schema the migrations create or grant on; `public` starts with PUBLIC. */
  readonly schemaUsage: Map<string, Set<string>>;
}

/** A reason the replayed history cannot be resolved for these objects, or null. */
type Refusal = string | null;

interface LedgerReference {
  readonly ledger: LedgerTable | null;
  readonly refusal: Refusal;
}

interface RoutineReference {
  readonly refusal: Refusal;
  readonly routines: readonly SweepRoutine[];
}

/** The outcome of replaying every migration statement. */
export interface RedemptionReplay {
  readonly head: RedemptionMigrationHead;
  readonly refusal: Refusal;
}

/** The vetted sweep routine of one schema at the head, or why the routine that carries its name is refused. */
export interface VettedSweepRoutine {
  readonly refusal: Refusal;
  readonly routine: SweepRoutine | null;
}

interface QualifiedName {
  readonly name: string;
  readonly schema: string | null;
}

const NO_LEDGER: LedgerReference = { ledger: null, refusal: null };
const NO_ROUTINES: RoutineReference = { refusal: null, routines: [] };

export const noPrivileges = (): TablePrivileges => ({ columns: new Map(), table: new Set() });

const stringValue = (node: Node | undefined): string | null =>
  node !== undefined && 'String' in node ? (node.String.sval ?? null) : null;

const stringList = (nodes: readonly Node[] | undefined): readonly (string | null)[] => (nodes ?? []).map(stringValue);

const listItems = (node: Node | undefined): readonly Node[] =>
  node !== undefined && 'List' in node ? (node.List.items ?? []) : [];

const presentStrings = (values: readonly (string | null)[]): readonly string[] | null =>
  values.every((value) => value !== null) ? values.map((value) => value ?? '') : null;

/** A one- or two-part name; an unqualified name resolves through the migration's search path, so its schema is null. */
const qualifiedName = (names: readonly (string | null)[]): QualifiedName | null => {
  const [first, second] = names;
  if (names.length === 1 && first !== null && first !== undefined) {
    return { name: first, schema: null };
  }
  return names.length === 2 && first !== null && first !== undefined && second !== null && second !== undefined
    ? { name: second, schema: first }
    : null;
};

const TYPE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['bigint', 'int8'],
  ['double precision', 'float8'],
  ['int', 'int4'],
  ['integer', 'int4'],
]);

/** A type as PostgreSQL resolves it from the parser's name: `double precision` is `float8`, `integer` is `int4`. */
const canonicalType = (type: TypeName | undefined): string => {
  const names = stringList(type?.names).map((name) => name ?? '');
  const unqualifiedNames = names[0] === 'pg_catalog' ? names.slice(1) : names;
  const base = unqualifiedNames.join('.');
  const resolved = TYPE_ALIASES.get(base) ?? base;
  const array = (type?.arrayBounds ?? []).length > 0 ? '[]' : '';
  const setof = type?.setof === true ? 'setof ' : '';
  return `${setof}${resolved}${array}`;
};

const INPUT_PARAMETER_MODES: ReadonlySet<string | undefined> = new Set([
  undefined,
  'FUNC_PARAM_DEFAULT',
  'FUNC_PARAM_IN',
  'FUNC_PARAM_INOUT',
  'FUNC_PARAM_VARIADIC',
]);

const functionParameter = (node: Node): FunctionParameter | null =>
  'FunctionParameter' in node ? node.FunctionParameter : null;

const parameterTypes = (parameters: readonly Node[] | undefined): readonly string[] => {
  const types: string[] = [];
  for (const node of parameters ?? []) {
    const parameter = functionParameter(node);
    if (parameter !== null && INPUT_PARAMETER_MODES.has(parameter.mode)) {
      types.push(canonicalType(parameter.argType));
    }
  }
  return types;
};

const objectArgumentTypes = (reference: ObjectWithArgs): readonly string[] =>
  (reference.objargs ?? []).flatMap((node) => ('TypeName' in node ? [canonicalType(node.TypeName)] : []));

/** The canonical argument types an object reference names, or null for a reference without an argument list. */
export const signatureArguments = (reference: ObjectWithArgs): readonly string[] | null => {
  if (reference.args_unspecified === true) {
    return null;
  }
  return reference.objfuncargs === undefined ? objectArgumentTypes(reference) : parameterTypes(reference.objfuncargs);
};

const sameArguments = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((type, index) => type === right[index]);

const removeFrom = <Item,>(items: Item[], item: Item): void => {
  const index = items.indexOf(item);
  if (index !== -1) {
    items.splice(index, 1);
  }
};

const unqualifiedRefusal = (kind: string): string =>
  `an unqualified ${kind} reference resolves through the migration search path and cannot be attributed to one schema`;

/** The ledger a relation names, a refusal when an unqualified relation names the ledger, or nothing. */
const ledgerRelation = (head: RedemptionMigrationHead, relation: RangeVar | undefined): LedgerReference => {
  if (relation?.relname !== REDEMPTION_LEDGER_TABLE || relation.catalogname !== undefined) {
    return NO_LEDGER;
  }
  if (relation.schemaname === undefined) {
    return { ledger: null, refusal: unqualifiedRefusal(REDEMPTION_LEDGER_TABLE) };
  }
  const { schemaname } = relation;
  return { ledger: head.ledgers.find((ledger) => ledger.schema === schemaname) ?? null, refusal: null };
};

const defaultName = (columns: readonly string[], suffix: string): string =>
  `${[REDEMPTION_LEDGER_TABLE, ...columns].join('_')}_${suffix}`;

const isKeyConstraint = (constraint: Constraint): boolean =>
  constraint.contype === CONSTR_PRIMARY || constraint.contype === CONSTR_UNIQUE;

/** A unique or primary key on plain columns, enforced immediately: an `ON CONFLICT (columns)` arbiter. */
const constraintArbiter = (constraint: Constraint, column: string | null): LedgerArbiter | null => {
  if (
    !isKeyConstraint(constraint) ||
    constraint.deferrable === true ||
    constraint.indexname !== undefined ||
    constraint.where_clause !== undefined
  ) {
    return null;
  }
  const columns = column === null ? presentStrings(stringList(constraint.keys)) : [column];
  if (columns === null || columns.length === 0) {
    return null;
  }
  const generated =
    constraint.contype === CONSTR_PRIMARY ? `${REDEMPTION_LEDGER_TABLE}_pkey` : defaultName(columns, 'key');
  return { columns, name: constraint.conname ?? generated };
};

const constraintNode = (node: Node): Constraint | null => ('Constraint' in node ? node.Constraint : null);

const columnConstraints = (column: ColumnDef): readonly Constraint[] => {
  const constraints: Constraint[] = [];
  for (const node of column.constraints ?? []) {
    const constraint = constraintNode(node);
    if (constraint !== null) {
      constraints.push(constraint);
    }
  }
  return constraints;
};

/** Adds one column with its inline NOT NULL and key constraints. */
const addColumn = (ledger: LedgerTable, column: ColumnDef): void => {
  const name = column.colname;
  if (name === undefined) {
    return;
  }
  const constraints = columnConstraints(column);
  ledger.columns.set(name, {
    notNull:
      column.is_not_null === true ||
      constraints.some(({ contype }) => contype === CONSTR_NOTNULL || contype === CONSTR_PRIMARY),
  });
  for (const constraint of constraints) {
    const arbiter = constraintArbiter(constraint, name);
    if (arbiter !== null) {
      ledger.arbiters.push(arbiter);
    }
  }
};

/** Adds one table constraint; a primary key makes its columns NOT NULL. */
const addConstraint = (ledger: LedgerTable, constraint: Constraint): Refusal => {
  if (constraint.indexname !== undefined) {
    return `a ${REDEMPTION_LEDGER_TABLE} constraint adopts index ${constraint.indexname}, whose columns the migrations do not declare`;
  }
  const arbiter = constraintArbiter(constraint, null);
  if (arbiter === null) {
    return null;
  }
  ledger.arbiters.push(arbiter);
  if (constraint.contype === CONSTR_PRIMARY) {
    for (const name of arbiter.columns) {
      const column = ledger.columns.get(name);
      if (column !== undefined) {
        column.notNull = true;
      }
    }
  }
  return null;
};

/** The privileges a newly created object receives from the default privileges of its schema and of every schema. */
const newObjectGrants = (
  head: RedemptionMigrationHead,
  object: DefaultObject,
  schema: string,
): Map<string, TablePrivileges> => {
  const grants = new Map<string, TablePrivileges>();
  const scopes = head.defaults.get(object);
  for (const scope of [scopes?.get(ALL_SCHEMAS), scopes?.get(schema)]) {
    for (const [grantee, privileges] of scope ?? []) {
      const current = grants.get(grantee) ?? noPrivileges();
      for (const privilege of privileges) {
        current.table.add(privilege);
      }
      grants.set(grantee, current);
    }
  }
  return grants;
};

const createLedger = (head: RedemptionMigrationHead, schema: string, elements: readonly Node[]): Refusal => {
  const ledger: LedgerTable = {
    arbiters: [],
    columns: new Map(),
    grants: newObjectGrants(head, TABLES_OBJECT, schema),
    indexes: new Set(),
    schema,
  };
  head.ledgers.push(ledger);
  for (const element of elements) {
    if ('ColumnDef' in element) {
      addColumn(ledger, element.ColumnDef);
    }
    const constraint = constraintNode(element);
    const refusal = constraint === null ? null : addConstraint(ledger, constraint);
    if (refusal !== null) {
      return refusal;
    }
  }
  return null;
};

const applyCreateTable = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('CreateStmt' in statement)) {
    return null;
  }
  const create = statement.CreateStmt;
  const { ledger, refusal } = ledgerRelation(head, create.relation);
  if (refusal !== null || create.relation?.relname !== REDEMPTION_LEDGER_TABLE) {
    return refusal;
  }
  if (create.partbound !== undefined || (create.inhRelations ?? []).length > 0 || create.ofTypename !== undefined) {
    return `${REDEMPTION_LEDGER_TABLE} is created as a partition, an inheritance child or a typed table; its columns are not declared`;
  }
  if (ledger !== null) {
    return create.if_not_exists === true ? null : `${REDEMPTION_LEDGER_TABLE} is created twice in one schema`;
  }
  return createLedger(head, create.relation.schemaname ?? '', [
    ...(create.tableElts ?? []),
    ...(create.constraints ?? []),
  ]);
};

const isLedgerIndex = (ledger: LedgerTable, name: string): boolean =>
  ledger.indexes.has(name) || ledger.arbiters.some((arbiter) => arbiter.name === name);

/**
 * A ledger index. A unique index on plain columns without a predicate is an arbiter; any other index only takes its
 * name. `CREATE ... IF NOT EXISTS` is skipped when the name already exists: when it names an index of the ledger the
 * head keeps that index, and a unique index whose name another relation of the schema might already own cannot be
 * proved to exist, so that history is refused rather than certified.
 */
const applyIndex = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('IndexStmt' in statement)) {
    return null;
  }
  const index = statement.IndexStmt;
  const { ledger, refusal } = ledgerRelation(head, index.relation);
  if (refusal !== null || ledger === null) {
    return refusal;
  }
  const columns = presentStrings(
    (index.indexParams ?? []).map((node) => ('IndexElem' in node ? (node.IndexElem.name ?? null) : null)),
  );
  const arbiterColumns =
    index.unique === true && index.whereClause === undefined && columns !== null && columns.length > 0 ? columns : null;
  const name = index.idxname ?? defaultName(columns ?? [], 'idx');
  if (index.if_not_exists === true && isLedgerIndex(ledger, name)) {
    return null;
  }
  if (index.if_not_exists === true && arbiterColumns !== null) {
    return `CREATE UNIQUE INDEX IF NOT EXISTS ${name} is skipped when another relation of schema ${ledger.schema} owns that name, so the ${REDEMPTION_LEDGER_TABLE} arbiter it declares cannot be proved; create it without IF NOT EXISTS`;
  }
  if (arbiterColumns === null) {
    ledger.indexes.add(name);
  } else {
    ledger.arbiters.push({ columns: arbiterColumns, name });
  }
  return null;
};

const dropArbiter = (ledger: LedgerTable, name: string | undefined): void => {
  const arbiter = ledger.arbiters.find((candidate) => candidate.name === name);
  if (arbiter !== undefined) {
    removeFrom(ledger.arbiters, arbiter);
  }
};

const renameArbiter = (ledger: LedgerTable, from: string | undefined, to: string): void => {
  const index = ledger.arbiters.findIndex((candidate) => candidate.name === from);
  const arbiter = ledger.arbiters[index];
  if (arbiter !== undefined) {
    ledger.arbiters.splice(index, 1, { columns: arbiter.columns, name: to });
  }
  if (from !== undefined && ledger.indexes.delete(from)) {
    ledger.indexes.add(to);
  }
};

const renameColumn = (ledger: LedgerTable, from: string, to: string): void => {
  const column = ledger.columns.get(from);
  if (column === undefined) {
    return;
  }
  ledger.columns.delete(from);
  ledger.columns.set(to, column);
  const renamed = ledger.arbiters.map(({ columns, name }) => ({
    columns: columns.map((each) => (each === from ? to : each)),
    name,
  }));
  ledger.arbiters.splice(0, ledger.arbiters.length, ...renamed);
  for (const privileges of ledger.grants.values()) {
    for (const names of privileges.columns.values()) {
      if (names.delete(from)) {
        names.add(to);
      }
    }
  }
};

const dropColumn = (ledger: LedgerTable, name: string): void => {
  ledger.columns.delete(name);
  const remaining = ledger.arbiters.filter((arbiter) => !arbiter.columns.includes(name));
  ledger.arbiters.splice(0, ledger.arbiters.length, ...remaining);
  for (const privileges of ledger.grants.values()) {
    for (const names of privileges.columns.values()) {
      names.delete(name);
    }
  }
};

const setNotNull = (ledger: LedgerTable, name: string | undefined, notNull: boolean): void => {
  const column = name === undefined ? undefined : ledger.columns.get(name);
  if (column !== undefined) {
    column.notNull = notNull;
  }
};

type AlterTableCommandHandler = (ledger: LedgerTable, command: AlterTableCmd) => Refusal;

/** The ALTER TABLE commands that change the ledger's columns, arbiters or nullability; any other leaves them. */
const ALTER_TABLE_COMMANDS: ReadonlyMap<string, AlterTableCommandHandler> = new Map<string, AlterTableCommandHandler>([
  [
    'AT_AddColumn',
    (ledger, { def }) => {
      if (def !== undefined && 'ColumnDef' in def) {
        addColumn(ledger, def.ColumnDef);
      }
      return null;
    },
  ],
  [
    'AT_AddConstraint',
    (ledger, { def }) => {
      const constraint = def === undefined ? null : constraintNode(def);
      return constraint === null ? null : addConstraint(ledger, constraint);
    },
  ],
  [
    'AT_DropColumn',
    (ledger, { name }) => {
      if (name !== undefined) {
        dropColumn(ledger, name);
      }
      return null;
    },
  ],
  [
    'AT_DropConstraint',
    (ledger, { name }) => {
      dropArbiter(ledger, name);
      return null;
    },
  ],
  [
    'AT_DropNotNull',
    (ledger, { name }) => {
      setNotNull(ledger, name, false);
      return null;
    },
  ],
  [
    'AT_SetNotNull',
    (ledger, { name }) => {
      setNotNull(ledger, name, true);
      return null;
    },
  ],
]);

const applyAlterTable = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('AlterTableStmt' in statement)) {
    return null;
  }
  const alter = statement.AlterTableStmt;
  if (alter.objtype !== undefined && alter.objtype !== OBJECT_TABLE) {
    return null;
  }
  const { ledger, refusal } = ledgerRelation(head, alter.relation);
  if (refusal !== null || ledger === null) {
    return refusal;
  }
  for (const node of alter.cmds ?? []) {
    const command = 'AlterTableCmd' in node ? node.AlterTableCmd : null;
    const handler = command?.subtype === undefined ? undefined : ALTER_TABLE_COMMANDS.get(command.subtype);
    const commandRefusal = command === null || handler === undefined ? null : handler(ledger, command);
    if (commandRefusal !== null) {
      return commandRefusal;
    }
  }
  return null;
};

const securityDefiner = (options: readonly Node[] | undefined, current: boolean): boolean => {
  let definer = current;
  for (const node of options ?? []) {
    const option = 'DefElem' in node ? node.DefElem : null;
    const argument = option?.defname === 'security' ? option.arg : undefined;
    if (argument !== undefined && 'Boolean' in argument) {
      definer = argument.Boolean.boolval === true;
    }
  }
  return definer;
};

const objectWithArgs = (node: Node | undefined): ObjectWithArgs | undefined =>
  node !== undefined && 'ObjectWithArgs' in node ? node.ObjectWithArgs : undefined;

/** The sweep routines an object reference names, a refusal for an unqualified one, or nothing. */
const routinesNamed = (head: RedemptionMigrationHead, reference: ObjectWithArgs | undefined): RoutineReference => {
  const name = qualifiedName(stringList(reference?.objname));
  if (reference === undefined || name?.name !== REDEMPTION_SWEEP_ROUTINE) {
    return NO_ROUTINES;
  }
  if (name.schema === null) {
    return { refusal: unqualifiedRefusal(REDEMPTION_SWEEP_ROUTINE), routines: [] };
  }
  const named = signatureArguments(reference);
  return {
    refusal: null,
    routines: head.routines.filter(
      (routine) => routine.schema === name.schema && (named === null || sameArguments(routine.arguments, named)),
    ),
  };
};

const routineReturn = (isProcedure: boolean, hasOutputs: boolean, returnType: TypeName | undefined): string => {
  if (isProcedure) {
    return 'procedure';
  }
  return hasOutputs && returnType === undefined ? 'record' : canonicalType(returnType);
};

const applyCreateFunction = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('CreateFunctionStmt' in statement)) {
    return null;
  }
  const create = statement.CreateFunctionStmt;
  const name = qualifiedName(stringList(create.funcname));
  if (name?.name !== REDEMPTION_SWEEP_ROUTINE) {
    return null;
  }
  if (name.schema === null) {
    return unqualifiedRefusal(REDEMPTION_SWEEP_ROUTINE);
  }
  const declared = parameterTypes(create.parameters);
  const hasOutputs = (create.parameters ?? []).some((node) => {
    const parameter = functionParameter(node);
    return parameter !== null && !INPUT_PARAMETER_MODES.has(parameter.mode);
  });
  const returns = routineReturn(create.is_procedure === true, hasOutputs, create.returnType);
  const existing = head.routines.find(
    (routine) => routine.schema === name.schema && sameArguments(routine.arguments, declared),
  );
  if (existing !== undefined) {
    // CREATE OR REPLACE keeps the routine's privileges; its return type and security mode are replaced.
    existing.returns = returns;
    existing.securityDefiner = securityDefiner(create.options, false);
    return null;
  }
  const execute = new Set<string>();
  for (const [grantee, { table }] of newObjectGrants(head, FUNCTIONS_OBJECT, name.schema)) {
    if (table.has(EXECUTE_PRIVILEGE)) {
      execute.add(grantee);
    }
  }
  head.routines.push({
    arguments: declared,
    execute,
    returns,
    schema: name.schema,
    securityDefiner: securityDefiner(create.options, false),
  });
  return null;
};

const applyAlterFunction = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('AlterFunctionStmt' in statement)) {
    return null;
  }
  const { actions, func } = statement.AlterFunctionStmt;
  const { refusal, routines } = routinesNamed(head, func);
  for (const routine of routines) {
    routine.securityDefiner = securityDefiner(actions, routine.securityDefiner);
  }
  return refusal;
};

const isRoutineObject = (objectType: string | undefined): boolean =>
  objectType === OBJECT_FUNCTION || objectType === OBJECT_ROUTINE;

const dropSchemas = (head: RedemptionMigrationHead, objects: readonly Node[]): Refusal => {
  const schemas = new Set(objects.map(stringValue));
  for (const schema of schemas) {
    head.schemaUsage.delete(schema ?? '');
  }
  for (const ledger of head.ledgers.filter((candidate) => schemas.has(candidate.schema))) {
    removeFrom(head.ledgers, ledger);
  }
  for (const routine of head.routines.filter((candidate) => schemas.has(candidate.schema))) {
    removeFrom(head.routines, routine);
  }
  return null;
};

const dropRoutines = (head: RedemptionMigrationHead, objects: readonly Node[]): Refusal => {
  for (const node of objects) {
    const named = routinesNamed(head, objectWithArgs(node));
    if (named.refusal !== null) {
      return named.refusal;
    }
    for (const routine of named.routines) {
      removeFrom(head.routines, routine);
    }
  }
  return null;
};

const dropLedgers = (head: RedemptionMigrationHead, objects: readonly Node[]): Refusal => {
  for (const node of objects) {
    const name = qualifiedName(stringList(listItems(node)));
    if (name?.name === REDEMPTION_LEDGER_TABLE && name.schema === null) {
      return unqualifiedRefusal(REDEMPTION_LEDGER_TABLE);
    }
    const ledger = head.ledgers.find(
      (candidate) => name?.name === REDEMPTION_LEDGER_TABLE && candidate.schema === name.schema,
    );
    if (ledger !== undefined) {
      removeFrom(head.ledgers, ledger);
    }
  }
  return null;
};

const dropIndexes = (head: RedemptionMigrationHead, objects: readonly Node[]): Refusal => {
  for (const node of objects) {
    const name = qualifiedName(stringList(listItems(node)));
    const owners = head.ledgers.filter(
      (ledger) =>
        name !== null && (name.schema === null || ledger.schema === name.schema) && isLedgerIndex(ledger, name.name),
    );
    if (name?.schema === null && owners.length > 0) {
      return unqualifiedRefusal(`index ${name.name}`);
    }
    for (const ledger of owners) {
      dropArbiter(ledger, name?.name);
      ledger.indexes.delete(name?.name ?? '');
    }
  }
  return null;
};

type DropHandler = (head: RedemptionMigrationHead, objects: readonly Node[]) => Refusal;

const DROP_HANDLERS: ReadonlyMap<string, DropHandler> = new Map<string, DropHandler>([
  ['OBJECT_INDEX', dropIndexes],
  ['OBJECT_SCHEMA', dropSchemas],
  [OBJECT_FUNCTION, dropRoutines],
  [OBJECT_ROUTINE, dropRoutines],
  [OBJECT_TABLE, dropLedgers],
]);

const applyDrop = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('DropStmt' in statement)) {
    return null;
  }
  const { objects = [], removeType } = statement.DropStmt;
  const handler = removeType === undefined ? undefined : DROP_HANDLERS.get(removeType);
  return handler === undefined ? null : handler(head, objects);
};

const renameRoutine = (head: RedemptionMigrationHead, reference: Node | undefined, newname: string): Refusal => {
  const { refusal, routines } = routinesNamed(head, objectWithArgs(reference));
  if (refusal !== null) {
    return refusal;
  }
  if (newname === REDEMPTION_SWEEP_ROUTINE) {
    return routines.length > 0
      ? null
      : `another routine is renamed to ${REDEMPTION_SWEEP_ROUTINE}; its declaration is not in the migrations`;
  }
  for (const routine of routines) {
    removeFrom(head.routines, routine);
  }
  return null;
};

type RenameStatement = Extract<Node, { readonly RenameStmt: unknown }>['RenameStmt'];
type RenameHandler = (head: RedemptionMigrationHead, rename: RenameStatement, newname: string) => Refusal;

const renameSchema: RenameHandler = (head, { subname }, newname) => {
  for (const owned of [...head.ledgers, ...head.routines]) {
    if (owned.schema === subname) {
      owned.schema = newname;
    }
  }
  const usage = head.schemaUsage.get(subname ?? '');
  head.schemaUsage.delete(subname ?? '');
  if (usage !== undefined) {
    head.schemaUsage.set(newname, usage);
  }
  return null;
};

const renameTable: RenameHandler = (head, { relation }, newname) => {
  const { ledger, refusal } = ledgerRelation(head, relation);
  if (refusal !== null) {
    return refusal;
  }
  if (newname === REDEMPTION_LEDGER_TABLE) {
    return ledger === null
      ? `another table is renamed to ${REDEMPTION_LEDGER_TABLE}; its columns and keys are not declared`
      : null;
  }
  if (ledger !== null) {
    removeFrom(head.ledgers, ledger);
  }
  return null;
};

const renameLedgerColumn: RenameHandler = (head, { relation, subname }, newname) => {
  const { ledger, refusal } = ledgerRelation(head, relation);
  if (ledger !== null && subname !== undefined) {
    renameColumn(ledger, subname, newname);
  }
  return refusal;
};

const renameConstraint: RenameHandler = (head, { relation, subname }, newname) => {
  const { ledger, refusal } = ledgerRelation(head, relation);
  if (ledger !== null) {
    renameArbiter(ledger, subname, newname);
  }
  return refusal;
};

const renameIndex: RenameHandler = (head, { relation }, newname) => {
  for (const ledger of head.ledgers) {
    if (relation?.schemaname === undefined || ledger.schema === relation.schemaname) {
      renameArbiter(ledger, relation?.relname, newname);
    }
  }
  return null;
};

const renameFunction: RenameHandler = (head, { object }, newname) => renameRoutine(head, object, newname);

const RENAME_HANDLERS: ReadonlyMap<string, RenameHandler> = new Map<string, RenameHandler>([
  ['OBJECT_COLUMN', renameLedgerColumn],
  ['OBJECT_INDEX', renameIndex],
  ['OBJECT_SCHEMA', renameSchema],
  ['OBJECT_TABCONSTRAINT', renameConstraint],
  [OBJECT_FUNCTION, renameFunction],
  [OBJECT_ROUTINE, renameFunction],
  [OBJECT_TABLE, renameTable],
]);

const applyRename = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('RenameStmt' in statement)) {
    return null;
  }
  const rename = statement.RenameStmt;
  const handler = rename.renameType === undefined ? undefined : RENAME_HANDLERS.get(rename.renameType);
  return handler === undefined ? null : handler(head, rename, rename.newname ?? '');
};

const applyAlterSchema = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('AlterObjectSchemaStmt' in statement)) {
    return null;
  }
  const move = statement.AlterObjectSchemaStmt;
  const newschema = move.newschema ?? '';
  if (move.objectType === OBJECT_TABLE) {
    const { ledger, refusal } = ledgerRelation(head, move.relation);
    if (ledger !== null) {
      ledger.schema = newschema;
    }
    return refusal;
  }
  if (!isRoutineObject(move.objectType)) {
    return null;
  }
  const { refusal, routines } = routinesNamed(head, objectWithArgs(move.object));
  for (const routine of routines) {
    routine.schema = newschema;
  }
  return refusal;
};

const granteeName = (node: Node): string | null => {
  const role = 'RoleSpec' in node ? node.RoleSpec : null;
  if (role?.roletype === 'ROLESPEC_PUBLIC') {
    return PUBLIC_GRANTEE;
  }
  return role?.roletype === 'ROLESPEC_CSTRING' ? (role.rolename ?? null) : null;
};

const grantees = (grant: GrantStmt): readonly string[] => {
  const names: string[] = [];
  for (const node of grant.grantees ?? []) {
    const name = granteeName(node);
    if (name !== null) {
      names.push(name);
    }
  }
  return names;
};

interface RequestedPrivilege {
  readonly columns: readonly string[] | null;
  readonly privilege: string;
}

/** The privileges one GRANT or REVOKE names; an omitted list is ALL, with or without a column list. */
const requestedPrivileges = (grant: GrantStmt, all: readonly string[]): readonly RequestedPrivilege[] => {
  const named = (grant.privileges ?? []).flatMap((node) => ('AccessPriv' in node ? [node.AccessPriv] : []));
  if (named.length === 0) {
    return all.map((privilege) => ({ columns: null, privilege }));
  }
  return named.flatMap(({ cols, priv_name: privilege }) => {
    const columns = cols === undefined ? null : stringList(cols).map((column) => column ?? '');
    if (privilege === undefined || privilege === 'all') {
      return (columns === null ? all : COLUMN_PRIVILEGES).map((each) => ({ columns, privilege: each }));
    }
    return [{ columns, privilege }];
  });
};

const applyTablePrivilege = (privileges: TablePrivileges, requested: RequestedPrivilege, isGrant: boolean): void => {
  const { columns, privilege } = requested;
  if (columns === null && isGrant) {
    privileges.table.add(privilege);
    return;
  }
  if (columns === null) {
    // Revoking a table privilege also revokes that privilege on every column.
    privileges.table.delete(privilege);
    privileges.columns.delete(privilege);
    return;
  }
  const granted = privileges.columns.get(privilege) ?? new Set<string>();
  for (const column of columns) {
    if (isGrant) {
      granted.add(column);
    } else {
      granted.delete(column);
    }
  }
  privileges.columns.set(privilege, granted);
};

const applyLedgerGrant = (ledger: LedgerTable, grant: GrantStmt): void => {
  const isGrant = grant.is_grant === true;
  const requested = requestedPrivileges(grant, TABLE_PRIVILEGES);
  for (const grantee of grantees(grant)) {
    const privileges = ledger.grants.get(grantee) ?? noPrivileges();
    for (const each of requested) {
      applyTablePrivilege(privileges, each, isGrant);
    }
    ledger.grants.set(grantee, privileges);
  }
};

const applyRoutineGrant = (routine: SweepRoutine, grant: GrantStmt): void => {
  if (!requestedPrivileges(grant, [EXECUTE_PRIVILEGE]).some(({ privilege }) => privilege === EXECUTE_PRIVILEGE)) {
    return;
  }
  for (const grantee of grantees(grant)) {
    if (grant.is_grant === true) {
      routine.execute.add(grantee);
    } else {
      routine.execute.delete(grantee);
    }
  }
};

const applySchemaWideGrant = (head: RedemptionMigrationHead, grant: GrantStmt): Refusal => {
  const schemas = new Set((grant.objects ?? []).map(stringValue));
  if (grant.objtype === OBJECT_TABLE) {
    for (const ledger of head.ledgers) {
      if (schemas.has(ledger.schema)) {
        applyLedgerGrant(ledger, grant);
      }
    }
  }
  if (isRoutineObject(grant.objtype)) {
    for (const routine of head.routines) {
      if (schemas.has(routine.schema)) {
        applyRoutineGrant(routine, grant);
      }
    }
  }
  return null;
};

/** USAGE on the schemas one GRANT or REVOKE names; a schema first seen in a grant starts without PUBLIC USAGE. */
const applySchemaGrant = (head: RedemptionMigrationHead, grant: GrantStmt): void => {
  if (!requestedPrivileges(grant, SCHEMA_PRIVILEGES).some(({ privilege }) => privilege === USAGE_PRIVILEGE)) {
    return;
  }
  for (const schema of (grant.objects ?? []).map(stringValue)) {
    const usage = head.schemaUsage.get(schema ?? '') ?? new Set<string>();
    head.schemaUsage.set(schema ?? '', usage);
    for (const grantee of grantees(grant)) {
      if (grant.is_grant === true) {
        usage.add(grantee);
      } else {
        usage.delete(grantee);
      }
    }
  }
};

const applyObjectGrant = (head: RedemptionMigrationHead, grant: GrantStmt, target: Node): Refusal => {
  if (grant.objtype === OBJECT_TABLE && 'RangeVar' in target) {
    const { ledger, refusal } = ledgerRelation(head, target.RangeVar);
    if (ledger !== null) {
      applyLedgerGrant(ledger, grant);
    }
    return refusal;
  }
  if (!isRoutineObject(grant.objtype)) {
    return null;
  }
  const { refusal, routines } = routinesNamed(head, objectWithArgs(target));
  for (const routine of routines) {
    applyRoutineGrant(routine, grant);
  }
  return refusal;
};

const applyGrant = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('GrantStmt' in statement)) {
    return null;
  }
  const grant = statement.GrantStmt;
  // REVOKE GRANT OPTION FOR keeps the privilege itself.
  if (grant.is_grant !== true && grant.grant_option === true) {
    return null;
  }
  if (grant.targtype === 'ACL_TARGET_ALL_IN_SCHEMA') {
    return applySchemaWideGrant(head, grant);
  }
  if (grant.targtype !== 'ACL_TARGET_OBJECT') {
    return null;
  }
  if (grant.objtype === OBJECT_SCHEMA) {
    applySchemaGrant(head, grant);
    return null;
  }
  for (const target of grant.objects ?? []) {
    const refusal = applyObjectGrant(head, grant, target);
    if (refusal !== null) {
      return refusal;
    }
  }
  return null;
};

const defaultObject = (objectType: string | undefined): DefaultObject | null => {
  if (objectType === OBJECT_TABLE) {
    return TABLES_OBJECT;
  }
  return isRoutineObject(objectType) ? FUNCTIONS_OBJECT : null;
};

const defaultOption = (options: readonly Node[], name: string): Node | null => {
  for (const node of options) {
    if ('DefElem' in node && node.DefElem.defname === name) {
      return node.DefElem.arg ?? null;
    }
  }
  return null;
};

const applyDefaultPrivileges = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('AlterDefaultPrivilegesStmt' in statement)) {
    return null;
  }
  const { action, options = [] } = statement.AlterDefaultPrivilegesStmt;
  const object = defaultObject(action?.objtype);
  if (action === undefined || object === null) {
    return null;
  }
  if (defaultOption(options, 'roles') !== null) {
    return 'default privileges FOR ROLE depend on which role runs each migration';
  }
  const schemas = listItems(defaultOption(options, 'schemas') ?? undefined).map((node) => stringValue(node) ?? '');
  const scopes = head.defaults.get(object) ?? new Map<string, Map<string, Set<string>>>();
  head.defaults.set(object, scopes);
  const requested = requestedPrivileges(action, object === TABLES_OBJECT ? TABLE_PRIVILEGES : [EXECUTE_PRIVILEGE]);
  for (const scope of schemas.length === 0 ? [ALL_SCHEMAS] : schemas) {
    const byGrantee = scopes.get(scope) ?? new Map<string, Set<string>>();
    scopes.set(scope, byGrantee);
    for (const grantee of grantees(action)) {
      const privileges = byGrantee.get(grantee) ?? new Set<string>();
      byGrantee.set(grantee, privileges);
      for (const { privilege } of requested) {
        if (action.is_grant === true) {
          privileges.add(privilege);
        } else {
          privileges.delete(privilege);
        }
      }
    }
  }
  return null;
};

/** Whether one element of a `CREATE SCHEMA` declares the ledger, an index of it or the sweep routine. */
const declaresRedemptionObject = (element: Node): boolean => {
  if ('CreateStmt' in element || 'IndexStmt' in element) {
    const relation = 'CreateStmt' in element ? element.CreateStmt.relation : element.IndexStmt.relation;
    return relation?.relname === REDEMPTION_LEDGER_TABLE;
  }
  return (
    'CreateFunctionStmt' in element &&
    stringList(element.CreateFunctionStmt.funcname).at(-1) === REDEMPTION_SWEEP_ROUTINE
  );
};

/**
 * A created schema grants USAGE to no one but its owner, the migrating role. Objects declared inside the `CREATE
 * SCHEMA` statement are not replayed, so a schema that declares the ledger or the sweep routine there is refused.
 */
const applyCreateSchema = (head: RedemptionMigrationHead, statement: Node): Refusal => {
  if (!('CreateSchemaStmt' in statement)) {
    return null;
  }
  const { schemaElts = [], schemaname } = statement.CreateSchemaStmt;
  if (schemaElts.some(declaresRedemptionObject)) {
    return `CREATE SCHEMA ${schemaname ?? ''} declares the redemption ledger or its sweep routine inside the statement; declare them as separate statements`;
  }
  if (schemaname !== undefined && !head.schemaUsage.has(schemaname)) {
    head.schemaUsage.set(schemaname, new Set());
  }
  return null;
};

const STATEMENT_HANDLERS: readonly ((head: RedemptionMigrationHead, statement: Node) => Refusal)[] = [
  applyCreateSchema,
  applyCreateTable,
  applyIndex,
  applyAlterTable,
  applyCreateFunction,
  applyAlterFunction,
  applyDrop,
  applyRename,
  applyAlterSchema,
  applyGrant,
  applyDefaultPrivileges,
];

/** PostgreSQL's built-in defaults: functions are executable by PUBLIC, tables grant nothing. */
const builtInDefaults = (): DefaultPrivileges =>
  new Map([
    [FUNCTIONS_OBJECT, new Map([[ALL_SCHEMAS, new Map([[PUBLIC_GRANTEE, new Set([EXECUTE_PRIVILEGE])]])]])],
    [TABLES_OBJECT, new Map()],
  ]);

/**
 * Replays the ordered top-level statements of every migration and answers the head of the ledger and the sweep
 * routine, or the first refusal: a statement that names these objects in a way the migrations cannot resolve.
 */
export const replayRedemptionMigrations = (statements: readonly Node[]): RedemptionReplay => {
  const head: RedemptionMigrationHead = {
    defaults: builtInDefaults(),
    ledgers: [],
    routines: [],
    schemaUsage: new Map([[PUBLIC_SCHEMA, new Set([PUBLIC_GRANTEE])]]),
  };
  for (const statement of statements) {
    for (const handler of STATEMENT_HANDLERS) {
      const refusal = handler(head, statement);
      if (refusal !== null) {
        return { head, refusal };
      }
    }
  }
  return { head, refusal: null };
};

/** The ledger's eligible arbiter: a unique or primary key on exactly (issuer, audience, jti), all NOT NULL. */
export const hasRedemptionArbiter = (ledger: LedgerTable): boolean =>
  REDEMPTION_IDENTITY_COLUMNS.every((name) => ledger.columns.get(name)?.notNull === true) &&
  ledger.arbiters.some(
    ({ columns }) =>
      columns.length === REDEMPTION_IDENTITY_COLUMNS.length &&
      REDEMPTION_IDENTITY_COLUMNS.every((name) => columns.includes(name)),
  );

/** The vetted sweep routine of the ledger's schema at the head, if one exists; a same-named overload is not it. */
export const vettedSweepRoutine = (head: RedemptionMigrationHead, schema: string): VettedSweepRoutine => {
  const routine = head.routines.find(
    (candidate) => candidate.schema === schema && sameArguments(candidate.arguments, SWEEP_ROUTINE_ARGUMENT_TYPES),
  );
  const signature = `${schema}.${REDEMPTION_SWEEP_ROUTINE}(double precision, integer)`;
  if (routine === undefined) {
    return { refusal: null, routine: null };
  }
  if (routine.returns !== SWEEP_ROUTINE_RETURN) {
    return { refusal: `${signature} returns ${routine.returns}, not integer`, routine: null };
  }
  if (!routine.securityDefiner) {
    return { refusal: `${signature} is not SECURITY DEFINER`, routine: null };
  }
  // A SECURITY DEFINER cleanup must be callable only by the audience's designated login.
  return routine.execute.has(PUBLIC_GRANTEE)
    ? { refusal: `${signature} is executable by PUBLIC: revoke EXECUTE from PUBLIC`, routine: null }
    : { refusal: null, routine };
};

/** The migrated privileges of one grantee on the ledger. */
export const migratedLedgerPrivileges = (ledger: LedgerTable, grantee: string): TablePrivileges =>
  ledger.grants.get(grantee) ?? noPrivileges();

export const migratedPublicLedgerPrivileges = (ledger: LedgerTable): TablePrivileges =>
  migratedLedgerPrivileges(ledger, PUBLIC_GRANTEE);

/** Whether the migrations leave EXECUTE on the routine to the grantee. */
export const migratedRoutineExecute = (routine: SweepRoutine, grantee: string): boolean => routine.execute.has(grantee);

/** Whether the migrations leave USAGE on the schema to the grantee, directly or through PUBLIC. */
export const migratedSchemaUsage = (head: RedemptionMigrationHead, schema: string, grantee: string): boolean => {
  const usage = head.schemaUsage.get(schema);
  return usage?.has(grantee) === true || usage?.has(PUBLIC_GRANTEE) === true;
};

export const migratedPublicSchemaUsage = (head: RedemptionMigrationHead, schema: string): boolean =>
  head.schemaUsage.get(schema)?.has(PUBLIC_GRANTEE) === true;

export const mergedPrivileges = (...sources: readonly TablePrivileges[]): TablePrivileges => {
  const merged = noPrivileges();
  for (const { columns, table } of sources) {
    for (const privilege of table) {
      merged.table.add(privilege);
    }
    for (const [privilege, names] of columns) {
      merged.columns.set(privilege, new Set([...(merged.columns.get(privilege) ?? []), ...names]));
    }
  }
  return merged;
};

/** Privileges as a role manifest declares them: a listed column set narrows SELECT, INSERT or UPDATE. */
export const privilegesOf = (
  privileges: readonly string[],
  columns?: Readonly<Partial<Record<string, readonly string[]>>>,
): TablePrivileges => {
  const result = noPrivileges();
  for (const privilege of privileges) {
    const names = privilege === DELETE_PRIVILEGE ? undefined : columns?.[privilege];
    if (names === undefined) {
      result.table.add(privilege);
    } else {
      result.columns.set(privilege, new Set(names));
    }
  }
  return result;
};

/** Whether the privileges cover the privilege on every named column, table-wide or per column. */
const coversColumns = (privileges: TablePrivileges, privilege: string, columns: readonly string[]): boolean =>
  privileges.table.has(privilege) || columns.every((column) => privileges.columns.get(privilege)?.has(column) === true);

/** INSERT on the inserted columns and SELECT on the arbiter the conflict target names. */
export const canRedeem = (privileges: TablePrivileges): boolean =>
  coversColumns(privileges, INSERT_PRIVILEGE, REDEMPTION_INSERT_COLUMNS) &&
  coversColumns(privileges, SELECT_PRIVILEGE, REDEMPTION_IDENTITY_COLUMNS);

/**
 * DELETE on the ledger, SELECT on every column the direct sweep reads, and UPDATE on at least one column: PostgreSQL
 * requires it for the `FOR UPDATE SKIP LOCKED` claim of the batch.
 */
export const canSweepDirectly = (privileges: TablePrivileges): boolean =>
  privileges.table.has(DELETE_PRIVILEGE) &&
  coversColumns(privileges, SELECT_PRIVILEGE, REDEMPTION_INSERT_COLUMNS) &&
  (privileges.table.has(UPDATE_PRIVILEGE) || (privileges.columns.get(UPDATE_PRIVILEGE)?.size ?? 0) > 0);
