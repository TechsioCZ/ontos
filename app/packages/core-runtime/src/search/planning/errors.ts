import { Schema } from 'effect';

export const PlanningBoundaryCauseSchema = Schema.TaggedStruct('SchemaError', {
  issue: Schema.Literals([
    'Filter',
    'Encoding',
    'Pointer',
    'MissingKey',
    'UnexpectedKey',
    'Composite',
    'InvalidType',
    'InvalidValue',
    'Forbidden',
    'AnyOf',
    'OneOf',
  ]),
});
const invalidFields = {
  cause: Schema.optionalKey(PlanningBoundaryCauseSchema),
  code: Schema.Literals([
    'schema',
    'context-override',
    'requirements-changed',
    'dependencies',
    'owner-contract',
    'invalid-receipt',
  ]),
};
const invalidSchema = Schema.TaggedStruct('SearchPlanningInvalid', invalidFields);
export const SearchPlanningInvalid = Schema.TaggedError<typeof invalidSchema.Type>()(
  'SearchPlanningInvalid',
  invalidFields,
);
export type SearchPlanningInvalidError = InstanceType<typeof SearchPlanningInvalid>;

const unsupportedFields = { code: Schema.Literals(['operation', 'capability', 'complete-read']) };
const unsupportedSchema = Schema.TaggedStruct('SearchPlanningUnsupported', unsupportedFields);
export const SearchPlanningUnsupported = Schema.TaggedError<typeof unsupportedSchema.Type>()(
  'SearchPlanningUnsupported',
  unsupportedFields,
);
export type SearchPlanningUnsupportedError = InstanceType<typeof SearchPlanningUnsupported>;

const clarificationFields = {
  questions: Schema.Array(Schema.Struct({ question: Schema.String, requirement: Schema.String })),
};
const clarificationSchema = Schema.TaggedStruct('SearchPlanningClarification', clarificationFields);
export const SearchPlanningClarification = Schema.TaggedError<typeof clarificationSchema.Type>()(
  'SearchPlanningClarification',
  clarificationFields,
);
export type SearchPlanningClarificationError = InstanceType<typeof SearchPlanningClarification>;

const deniedFields = { code: Schema.Literal('current-access-denied') };
const deniedSchema = Schema.TaggedStruct('SearchPlanningDenied', deniedFields);
export const SearchPlanningDenied = Schema.TaggedError<typeof deniedSchema.Type>()(
  'SearchPlanningDenied',
  deniedFields,
);
export type SearchPlanningDeniedError = InstanceType<typeof SearchPlanningDenied>;

const unavailableFields = { code: Schema.Literals(['owner-read', 'current-access']), retryable: Schema.Boolean };
const unavailableSchema = Schema.TaggedStruct('SearchPlanningUnavailable', unavailableFields);
export const SearchPlanningUnavailable = Schema.TaggedError<typeof unavailableSchema.Type>()(
  'SearchPlanningUnavailable',
  unavailableFields,
);
export type SearchPlanningUnavailableError = InstanceType<typeof SearchPlanningUnavailable>;

const missingFields = { code: Schema.Literal('owner-not-found') };
const missingSchema = Schema.TaggedStruct('SearchPlanningOwnerNotFound', missingFields);
export const SearchPlanningOwnerNotFound = Schema.TaggedError<typeof missingSchema.Type>()(
  'SearchPlanningOwnerNotFound',
  missingFields,
);
export type SearchPlanningOwnerNotFoundError = InstanceType<typeof SearchPlanningOwnerNotFound>;

const rejectedFields = { code: Schema.Literal('owner-rejected') };
const rejectedSchema = Schema.TaggedStruct('SearchPlanningRejected', rejectedFields);
export const SearchPlanningRejected = Schema.TaggedError<typeof rejectedSchema.Type>()(
  'SearchPlanningRejected',
  rejectedFields,
);
export type SearchPlanningRejectedError = InstanceType<typeof SearchPlanningRejected>;

const budgetFields = { code: Schema.Literals(['reservation', 'deadline', 'owner-result-limit']) };
const budgetSchema = Schema.TaggedStruct('SearchPlanningBudgetExceeded', budgetFields);
export const SearchPlanningBudgetExceeded = Schema.TaggedError<typeof budgetSchema.Type>()(
  'SearchPlanningBudgetExceeded',
  budgetFields,
);
export type SearchPlanningBudgetExceededError = InstanceType<typeof SearchPlanningBudgetExceeded>;

export type SearchPlanningFailure =
  | SearchPlanningInvalidError
  | SearchPlanningUnsupportedError
  | SearchPlanningClarificationError
  | SearchPlanningDeniedError
  | SearchPlanningUnavailableError
  | SearchPlanningOwnerNotFoundError
  | SearchPlanningRejectedError
  | SearchPlanningBudgetExceededError;

/** Retain the schema failure identity without retaining its input, issue tree or raw query text. */
export const planningSchemaFailure = (error: Schema.SchemaError): SearchPlanningInvalidError =>
  new SearchPlanningInvalid({
    cause: { _tag: 'SchemaError', issue: error.issue._tag },
    code: 'schema',
  });
