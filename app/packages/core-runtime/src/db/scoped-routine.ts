import { PgTypes } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Effect, Option, Result, Schema } from 'effect';
import { findPostgresFailure } from '../database/postgres-failure.ts';
import { registerRoutine } from '../observability/database-routines.ts';
import { ScopedRoutineInvocationError } from './scoped-routine-error.ts';
import type { ScopedRoutineInvocationErrorCode } from './scoped-routine-error.ts';

export { SCOPED_ROUTINE_INVOCATION_ERROR_CODES } from './scoped-routine-error.ts';
export { ScopedRoutineInvocationError } from './scoped-routine-error.ts';
export type { ScopedRoutineInvocationErrorCode } from './scoped-routine-error.ts';

const scopedRoutineDeclaration: unique symbol = Symbol('@app/core-runtime/db/scoped-routine/declaration');

class ScopedRoutinePrivateStorage {
  declare readonly [scopedRoutineDeclaration]?: true;

  static create<PublicFields extends object>(
    publicFields: PublicFields,
  ): ScopedRoutinePrivateStorage & Readonly<PublicFields> {
    const storage = Object.assign(new ScopedRoutinePrivateStorage(), publicFields);
    Object.freeze(storage);
    return storage;
  }
}

export const SCOPED_ROUTINE_PARAMETER_TYPES = [
  'bigint',
  'bigint[]',
  'boolean',
  'boolean[]',
  'date',
  'date[]',
  'integer',
  'integer[]',
  'jsonb',
  'jsonb[]',
  'numeric',
  'numeric[]',
  'smallint',
  'smallint[]',
  'text',
  'text[]',
  'timestamptz',
  'timestamptz[]',
  'uuid',
  'uuid[]',
] as const;
export type ScopedRoutineParameterType = (typeof SCOPED_ROUTINE_PARAMETER_TYPES)[number];

export type ScopedRoutineContextParameter = Readonly<{
  readonly source: 'legalEntityId' | 'tenantId';
  readonly type: 'uuid';
}>;

export type ScopedRoutineInputParameter = Readonly<{
  readonly nullable?: boolean;
  readonly source: 'input';
  readonly type: ScopedRoutineParameterType;
}>;

export type ScopedRoutineParameter = ScopedRoutineContextParameter | ScopedRoutineInputParameter;

type ScalarValueByType = Readonly<{
  bigint: bigint | string;
  boolean: boolean;
  date: string;
  integer: number;
  jsonb: object | readonly unknown[];
  numeric: string;
  smallint: number;
  text: string;
  timestamptz: Date | string;
  uuid: string;
}>;

type ScopedRoutineParameterValue<Type extends ScopedRoutineParameterType> =
  Type extends `${infer Element extends keyof ScalarValueByType}[]`
    ? readonly ScalarValueByType[Element][]
    : Type extends keyof ScalarValueByType
      ? ScalarValueByType[Type]
      : never;

export type ScopedRoutineInputValues<Parameters extends readonly ScopedRoutineParameter[]> =
  Parameters extends readonly [
    infer Head extends ScopedRoutineParameter,
    ...infer Tail extends readonly ScopedRoutineParameter[],
  ]
    ? Head extends ScopedRoutineInputParameter
      ? readonly [
          Head['nullable'] extends true
            ? ScopedRoutineParameterValue<Head['type']> | null
            : ScopedRoutineParameterValue<Head['type']>,
          ...ScopedRoutineInputValues<Tail>,
        ]
      : ScopedRoutineInputValues<Tail>
    : readonly [];

export interface ScopedRoutineDefinitionInput<
  RowSchema extends Schema.ConstraintDecoder<object> = Schema.ConstraintDecoder<object>,
  Parameters extends readonly ScopedRoutineParameter[] = readonly ScopedRoutineParameter[],
> {
  readonly name: string;
  /** The public OntOS module key that owns the routine and its migration. */
  readonly ownerModuleKey: string;
  /** Exact PostgreSQL overload signature, including Core-injected context arguments. */
  readonly parameters: Parameters;
  /** Owner-declared decoder for the routine's object-row result. */
  readonly resultSchema: RowSchema;
  /** Stable, owner-local evidence key. This is safe to place in traces and typed failures. */
  readonly routineKey: string;
  readonly schema: string;
}

export type ScopedRoutineDefinition<
  RowSchema extends Schema.ConstraintDecoder<object> = Schema.ConstraintDecoder<object>,
  Parameters extends readonly ScopedRoutineParameter[] = readonly ScopedRoutineParameter[],
> = ScopedRoutinePrivateStorage &
  Readonly<ScopedRoutineDefinitionInput<RowSchema, Parameters>> & {
    readonly [scopedRoutineDeclaration]: true;
  };

export interface ScopedRoutineInvoker {
  readonly invoke: <
    RowSchema extends Schema.ConstraintDecoder<object>,
    const Parameters extends readonly ScopedRoutineParameter[],
  >(
    routine: ScopedRoutineDefinition<RowSchema, Parameters>,
    values: ScopedRoutineInputValues<Parameters>,
  ) => Effect.Effect<readonly RowSchema['Type'][], ScopedRoutineInvocationError>;
}

/** Minimum verified context needed to inject owner-routine scope arguments. */
export interface ScopedRoutineScope {
  readonly legalEntityId?: string;
  readonly tenantId: string;
}

export type ScopedRoutineSqlExecution = (statement: SQL) => Effect.Effect<readonly object[], EffectDrizzleQueryError>;

const postgresIdentifier = /^[a-z][a-z0-9_]{0,62}$/u;
const moduleKey = /^[a-z][a-z0-9]*(?:[.-][a-z0-9][a-z0-9-]*)*$/u;
const evidenceKey = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const parameterTypes = new Set<string>(SCOPED_ROUTINE_PARAMETER_TYPES);

/**
 * The native driver infers scalars, strings, and non-empty homogeneous arrays from their JavaScript
 * values. JSON documents and empty arrays carry no inferable PostgreSQL type, so they are bound with
 * the routine's declared type instead.
 */
interface ParameterTypeBinding {
  readonly cast: SQL;
  readonly elementOid?: number;
  readonly json?: true;
}

const parameterTypeBindings: Readonly<Record<ScopedRoutineParameterType, ParameterTypeBinding>> = Object.freeze({
  bigint: { cast: sql.raw('bigint') },
  'bigint[]': { cast: sql.raw('bigint[]'), elementOid: PgTypes.OID.int8 },
  boolean: { cast: sql.raw('boolean') },
  'boolean[]': { cast: sql.raw('boolean[]'), elementOid: PgTypes.OID.bool },
  date: { cast: sql.raw('date') },
  'date[]': { cast: sql.raw('date[]'), elementOid: PgTypes.OID.date },
  integer: { cast: sql.raw('integer') },
  'integer[]': { cast: sql.raw('integer[]'), elementOid: PgTypes.OID.int4 },
  jsonb: { cast: sql.raw('jsonb'), json: true },
  'jsonb[]': { cast: sql.raw('jsonb[]'), elementOid: PgTypes.OID.jsonb, json: true },
  numeric: { cast: sql.raw('numeric') },
  'numeric[]': { cast: sql.raw('numeric[]'), elementOid: PgTypes.OID.numeric },
  smallint: { cast: sql.raw('smallint') },
  'smallint[]': { cast: sql.raw('smallint[]'), elementOid: PgTypes.OID.int2 },
  text: { cast: sql.raw('text') },
  'text[]': { cast: sql.raw('text[]'), elementOid: PgTypes.OID.text },
  timestamptz: { cast: sql.raw('timestamptz') },
  'timestamptz[]': { cast: sql.raw('timestamptz[]'), elementOid: PgTypes.OID.timestamptz },
  uuid: { cast: sql.raw('uuid') },
  'uuid[]': { cast: sql.raw('uuid[]'), elementOid: PgTypes.OID.uuid },
});

const ScopedRoutineDefinitionInvariantError = Schema.TaggedError<Error>()('ScopedRoutineDefinitionInvariantError', {
  message: Schema.String,
});

const failRoutineDefinition: (message: string) => never = (message) => {
  throw new ScopedRoutineDefinitionInvariantError({ message });
};

type ScopedRoutineContextSource = Exclude<ScopedRoutineParameter['source'], 'input'>;

const validateRoutineParameter = (parameter: ScopedRoutineParameter): ScopedRoutineContextSource | undefined => {
  if (!parameterTypes.has(parameter.type)) {
    return failRoutineDefinition('Scoped routine parameter type is not allowlisted');
  }
  if (parameter.source !== 'input' && parameter.type !== 'uuid') {
    return failRoutineDefinition('Scoped routine context parameters must use the uuid type');
  }
  if (parameter.source === 'tenantId' || parameter.source === 'legalEntityId') {
    return parameter.source;
  }
  if (parameter.source !== 'input') {
    return failRoutineDefinition('Scoped routine parameter source is invalid');
  }
  return undefined;
};

const countRoutineContextParameters = (parameters: readonly ScopedRoutineParameter[]) => {
  let tenantParameters = 0;
  let legalEntityParameters = 0;
  for (const parameter of parameters) {
    const source = validateRoutineParameter(parameter);
    if (source === 'tenantId') {
      tenantParameters += 1;
    } else if (source === 'legalEntityId') {
      legalEntityParameters += 1;
    }
  }
  return { legalEntityParameters, tenantParameters };
};

const assertRoutineDefinition = (definition: ScopedRoutineDefinitionInput): void => {
  if (!moduleKey.test(definition.ownerModuleKey)) {
    failRoutineDefinition('Scoped routine ownerModuleKey is invalid');
  }
  if (!evidenceKey.test(definition.routineKey)) {
    failRoutineDefinition('Scoped routine routineKey is invalid');
  }
  if (!postgresIdentifier.test(definition.schema) || !postgresIdentifier.test(definition.name)) {
    failRoutineDefinition('Scoped routine schema or name is not a safe PostgreSQL identifier');
  }
  if (definition.parameters.length === 0 || definition.parameters[0]?.source !== 'tenantId') {
    failRoutineDefinition('Scoped routines must receive the verified tenantId as their first argument');
  }
  const { legalEntityParameters, tenantParameters } = countRoutineContextParameters(definition.parameters);
  if (tenantParameters !== 1 || legalEntityParameters > 1) {
    failRoutineDefinition('Scoped routine context parameters must be unique');
  }
};

/**
 * Declares one owner-controlled SECURITY DEFINER allowlist entry.
 * Definitions belong at module scope beside the owning persistence adapter, never in
 * request-derived code.
 */
export const defineScopedRoutine = <
  RowSchema extends Schema.ConstraintDecoder<object>,
  const Parameters extends readonly ScopedRoutineParameter[],
>(
  definition: ScopedRoutineDefinitionInput<RowSchema, Parameters>,
): ScopedRoutineDefinition<RowSchema, Parameters> => {
  assertRoutineDefinition(definition);
  for (const parameter of definition.parameters) {
    Object.freeze(parameter);
  }
  Object.freeze(definition.parameters);
  registerRoutine(definition.schema, definition.name);
  return ScopedRoutinePrivateStorage.create({
    ...definition,
    [scopedRoutineDeclaration]: true as const,
  });
};

const invocationError = (
  routine: ScopedRoutineDefinition,
  code: ScopedRoutineInvocationErrorCode,
  reason: string,
  failure?: EffectDrizzleQueryError,
): ScopedRoutineInvocationError => {
  const metadata = failure === undefined ? Option.none() : findPostgresFailure(failure);
  return new ScopedRoutineInvocationError({
    code,
    constraint: metadata.pipe(Option.flatMap(({ constraint }) => Option.fromUndefinedOr(constraint))),
    ownerModuleKey: routine.ownerModuleKey,
    postgresCode: metadata.pipe(Option.map(({ code: postgresCode }) => postgresCode)),
    reason,
    routineKey: routine.routineKey,
  });
};

const invalidDeclarationError = (): ScopedRoutineInvocationError =>
  new ScopedRoutineInvocationError({
    code: 'scoped_routine_arguments_invalid',
    constraint: Option.none(),
    ownerModuleKey: 'unknown',
    postgresCode: Option.none(),
    reason: 'The scoped routine declaration is not an owner allowlist entry',
    routineKey: 'unknown',
  });

const AnyScopedRoutineDefinitionSchema = Schema.instanceOf(ScopedRoutinePrivateStorage).check(
  Schema.makeFilter((declaration) =>
    declaration[scopedRoutineDeclaration] === true && Object.isFrozen(declaration)
      ? undefined
      : 'Expected an immutable owner scoped-routine allowlist entry',
  ),
);

const resolveInvocationValues = <
  RowSchema extends Schema.ConstraintDecoder<object>,
  Parameters extends readonly ScopedRoutineParameter[],
>(
  routine: ScopedRoutineDefinition<RowSchema, Parameters>,
  inputValues: ScopedRoutineInputValues<Parameters>,
  scope: ScopedRoutineScope,
): Effect.Effect<readonly unknown[], ScopedRoutineInvocationError> => {
  const expectedInputCount = routine.parameters.filter(({ source }) => source === 'input').length;
  if (inputValues.length !== expectedInputCount) {
    return Effect.fail(
      invocationError(
        routine,
        'scoped_routine_arguments_invalid',
        'The scoped routine arguments do not match its declared signature',
      ),
    );
  }
  const values: unknown[] = [];
  let inputIndex = 0;
  for (const parameter of routine.parameters) {
    if (parameter.source === 'tenantId') {
      values.push(scope.tenantId);
    } else if (parameter.source === 'legalEntityId') {
      if (scope.legalEntityId === undefined) {
        return Effect.fail(
          invocationError(
            routine,
            'scoped_routine_scope_missing',
            'The scoped routine requires a verified legal entity',
          ),
        );
      }
      values.push(scope.legalEntityId);
    } else {
      values.push(inputValues[inputIndex]);
      inputIndex += 1;
    }
  }
  return Effect.succeed(Object.freeze(values));
};

const invocationStatement = (
  routine: ScopedRoutineDefinition,
  values: readonly unknown[],
): Result.Result<SQL, PgTypes.CodecError> =>
  Result.map(
    Result.all(
      routine.parameters.map((parameter, index): Result.Result<unknown, PgTypes.CodecError> => {
        const value = values[index];
        const binding = parameterTypeBindings[parameter.type];
        if (value === null) {
          return Result.succeed(value);
        }
        if (binding.elementOid === undefined) {
          return Result.succeed(binding.json === true ? PgTypes.jsonb(value) : value);
        }
        return Array.isArray(value) && (binding.json === true || value.length === 0)
          ? PgTypes.array(value, binding.elementOid)
          : Result.succeed(value);
      }),
    ),
    (bound) => {
      /**
       * A bare array interpolated into a Drizzle template becomes a parenthesised value list —
       * `($1, $2)` — which is an `IN` list, not an array literal, so every array-typed owner
       * parameter would be cast as `($1)::text[]` and refused by PostgreSQL as an invalid text
       * representation. Binding it explicitly keeps one placeholder per declared parameter, and
       * the driver encodes the array itself.
       */
      const parameters = routine.parameters.map(
        (parameter, index) => sql`${sql.param(bound[index])}::${parameterTypeBindings[parameter.type].cast}`,
      );
      const separator = sql.raw(', ');
      return sql`select * from ${sql.identifier(routine.schema)}.${sql.identifier(routine.name)}(${sql.join(parameters, separator)})`;
    },
  );

/** Internal live adapter used only while Core owns the active transaction. */
export const scopedRoutineInvokerFromTransaction = (
  execute: ScopedRoutineSqlExecution,
  scope: ScopedRoutineScope,
): ScopedRoutineInvoker => ({
  invoke: <
    RowSchema extends Schema.ConstraintDecoder<object>,
    const Parameters extends readonly ScopedRoutineParameter[],
  >(
    routine: ScopedRoutineDefinition<RowSchema, Parameters>,
    inputValues: ScopedRoutineInputValues<Parameters>,
  ): Effect.Effect<readonly RowSchema['Type'][], ScopedRoutineInvocationError> => {
    if (!Schema.is(AnyScopedRoutineDefinitionSchema)(routine)) {
      return Effect.fail(invalidDeclarationError());
    }
    return resolveInvocationValues(routine, inputValues, scope).pipe(
      Effect.flatMap((values) =>
        Result.match(invocationStatement(routine, values), {
          onFailure: () =>
            Effect.fail(
              invocationError(
                routine,
                'scoped_routine_arguments_invalid',
                'The scoped routine arguments do not match its declared signature',
              ),
            ),
          onSuccess: Effect.succeed,
        }),
      ),
      Effect.flatMap((statement) =>
        execute(statement).pipe(
          Effect.mapError((failure) =>
            invocationError(
              routine,
              'scoped_routine_invocation_failed',
              'The scoped database routine could not be executed',
              failure,
            ),
          ),
        ),
      ),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))),
      Effect.mapError((failure) =>
        Schema.is(ScopedRoutineInvocationError)(failure)
          ? failure
          : invocationError(
              routine,
              'scoped_routine_result_invalid',
              'The scoped database routine returned an invalid result',
            ),
      ),
      // Owners answer a failed routine as their own unavailability, so its metadata is recorded where it is still
      // known. No argument, row or statement is part of it.
      Effect.tapError(({ code, constraint, ownerModuleKey, postgresCode, routineKey }) =>
        Effect.logWarning('An owner routine invocation failed', {
          code,
          constraint: Option.getOrUndefined(constraint),
          ownerModuleKey,
          postgresCode: Option.getOrUndefined(postgresCode),
          routineKey,
        }),
      ),
      Effect.withSpan('ScopedTransactionExecutor.invoke', {
        attributes: {
          ownerModuleKey: routine.ownerModuleKey,
          routineKey: routine.routineKey,
        },
      }),
    );
  },
});
