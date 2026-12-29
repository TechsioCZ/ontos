/**
 * MCP tool contributions of a MicroVertical (`publicSurface.mcp`).
 *
 * A vertical authors {@link OntosMcpContributionInput} next to its manifest: module texts, which reads, commands
 * and named Actions agents may use, and their Czech/English titles. The module contract generator turns it into the
 * serialized {@link OntosMcpContribution} in the contract and a separate {@link OntosMcpToolCatalog} artifact: the
 * tools with JSON Schemas derived from the vertical's own Effect Schemas and the HTTP path of each handler on the
 * vertical's BFF. The contract pins that artifact by digest, so every runtime that reads the active composition
 * carries only the module texts; the Shell loads a module's tools when its MCP endpoint needs them. Core and the
 * Shell never name a vertical, a tool or a schema.
 */
import { Match, Predicate, Result, Schema } from 'effect';

const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const ActionSlugSchema = nonEmpty.check(Schema.isPattern(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u));

export const OntosMcpTextSchema = Schema.Struct({
  cs: nonEmpty.check(Schema.isMaxLength(400)),
  en: nonEmpty.check(Schema.isMaxLength(400)),
});
export type OntosMcpText = typeof OntosMcpTextSchema.Type;

/** Where a command's optimistic-concurrency revision lives in the answer of one read. */
export const OntosMcpRevisionSchema = Schema.Struct({
  /** Dot path of the revision in the read answer when no prefix matches, e.g. `revision`. */
  field: nonEmpty,
  /** Commands whose tag starts with `prefix` read their revision at `field` instead (per-agenda revisions). */
  fieldsByCommandPrefix: Schema.Array(Schema.Struct({ field: nonEmpty, prefix: nonEmpty })),
  /** Path of the read on the vertical BFF, e.g. `/reads/records`. */
  path: nonEmpty,
  /** JSON body of the read. */
  query: Schema.Record(Schema.String, Schema.Json),
});
export type OntosMcpRevision = typeof OntosMcpRevisionSchema.Type;

export const OntosMcpToolSchema = Schema.Struct({
  /** Required module access: `read` for reads, `write` for commands and Actions. */
  access: Schema.Literals(['read', 'write']),
  /** An agent acting on its own may only propose this change for approval, never run it directly. */
  agentProposalOnly: Schema.Boolean,
  description: Schema.optionalKey(OntosMcpTextSchema),
  /** Removes, cancels or voids data or access; clients ask before calling. */
  destructive: Schema.Boolean,
  /**
   * Never listed as its own typed MCP tool; agents reach it only through the generic tools (`ontos_capabilities`,
   * `ontos_read`, `ontos_execute`, `ontos_propose`) under the same rights. Absent: listed when the budget allows.
   */
  genericOnly: Schema.optionalKey(Schema.Literal(true)),
  /** Stable id: `<moduleId>/read/<slug>`, `<moduleId>/command/<Tag>` or `<moduleId>/action/<slug>`. */
  id: nonEmpty,
  /** JSON Schema of the tool arguments; `$ref`s point into the contribution's `definitions`. */
  inputSchema: Schema.Record(Schema.String, Schema.Json),
  /**
   * Handler on the vertical BFF (`path` relative to `/<appId>-api`). With `commandTag` the arguments are wrapped as
   * `{ command: { _tag, ...arguments }, expectedRevision }`; otherwise they are posted as they are.
   */
  invoke: Schema.Struct({ commandTag: Schema.optionalKey(nonEmpty), path: nonEmpty }),
  /** Flag of the revision read answer that must not be `false` for the person to run this directly. */
  liveRight: Schema.optionalKey(nonEmpty),
  /** MCP tool name, `^[a-z0-9_]{1,64}$`. */
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,64}$/u)),
  /** Other deployment app ids whose gateway assertions the handler needs as reference credentials. */
  referenceAudiences: Schema.Array(nonEmpty),
  title: OntosMcpTextSchema,
});
export type OntosMcpTool = typeof OntosMcpToolSchema.Type;

/**
 * The module's agent review read (`@app/shared-contracts/agent-review`): the approval platform asks it, as the
 * reading person, whether a proposal is visible to them, whether they can carry it out, its before -> after lines,
 * its undo plan and its follow-up after approval. Modules without it get the platform's generic handling.
 */
export const OntosMcpApprovalReviewSchema = Schema.Struct({
  /** Path of the read on the vertical BFF, e.g. `/reads/agent-review`. */
  path: nonEmpty,
  /** Records are private per person: when the review read is unavailable, the module's proposals stay hidden. */
  privateRecords: Schema.Boolean,
});
export type OntosMcpApprovalReview = typeof OntosMcpApprovalReviewSchema.Type;

const shellPagePath = Schema.String.check(Schema.isPattern(/^\/[a-z0-9/-]*$/u));

/**
 * Shell page where people review the module's own AI changes (its `ownProposalEngine` batches). The approval queue
 * („Ke schválení“) links each such batch there with `label`, e.g. „Otevřít v modulu“.
 */
export const OntosMcpApprovalsPageSchema = Schema.Struct({
  label: OntosMcpTextSchema,
  /** Shell page below `/<lang>`, e.g. `/<page>/schvalovani-ai`. */
  path: shellPagePath,
});
export type OntosMcpApprovalsPage = typeof OntosMcpApprovalsPageSchema.Type;

/** Record navigation owned by the module. Records are resolved only from its read as the viewer. */
export const OntosMcpRecordLinkSchema = Schema.Struct({
  /** Exact commands which touch this record, and the field containing its id. */
  commands: Schema.Array(Schema.Struct({ idField: nonEmpty, tag: nonEmpty })),
  idField: nonEmpty,
  labelField: nonEmpty,
  path: shellPagePath,
  /** Target kind used by this module’s own proposal engine, when it has one. */
  proposalTargetKind: Schema.optionalKey(nonEmpty),
  queryParam: Schema.String.check(Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]*$/u)),
  /** Dot path of the visible record array in the module's declared revision read. */
  recordsPath: nonEmpty,
  resourceType: nonEmpty,
});
export type OntosMcpRecordLink = typeof OntosMcpRecordLinkSchema.Type;

/**
 * Czech names of the fields of the module's commands and Action payloads, by wire key, e.g. `{ dueDate: 'Termín' }`.
 * The approval queue labels the lines of a stored command with them when the module gives no lines of its own.
 */
export const OntosMcpCommandFieldLabelsSchema = Schema.Record(
  Schema.String.check(Schema.isPattern(/^[A-Za-z]\w{0,99}$/u)),
  nonEmpty.check(Schema.isMaxLength(300)),
);
export type OntosMcpCommandFieldLabels = typeof OntosMcpCommandFieldLabelsSchema.Type;

/** Where the module's release serves its tool catalog, next to its deployment contract. */
export const ONTOS_MODULE_MCP_TOOL_CATALOG_PATH = '/.well-known/ontos-module-mcp-tools.json' as const;

/** The tools of one module's MCP contribution: an artifact of the module release, pinned by its contract. */
export const OntosMcpToolCatalogSchema = Schema.Struct({
  /** Shared JSON Schema definitions of the tools (`#/$defs/<key>`). */
  definitions: Schema.Record(Schema.String, Schema.Json),
  tools: Schema.Array(OntosMcpToolSchema),
});
export type OntosMcpToolCatalog = typeof OntosMcpToolCatalogSchema.Type;

/** Exact text codec of the tool catalog artifact; its SHA-256 is the digest the contract pins. */
export const OntosMcpToolCatalogJsonSchema = Schema.fromJsonString(OntosMcpToolCatalogSchema);

export const OntosMcpToolCatalogReferenceSchema = Schema.Struct({
  /** Path of the artifact on the module release's public origin (the origin of its contract URL). */
  path: Schema.Literal(ONTOS_MODULE_MCP_TOOL_CATALOG_PATH),
  /** Lowercase hex SHA-256 of the exact artifact text. */
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  /** Number of tools in the artifact, so listings can count them without loading it. */
  toolCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type OntosMcpToolCatalogReference = typeof OntosMcpToolCatalogReferenceSchema.Type;

/**
 * Every command tag of the module's command-union Actions (`{ command, expectedRevision }`), hidden commands
 * included, with the slugs of the Actions whose command union accepts it. Derived from the published Action payloads,
 * so the platform addresses a stored command to the Action that owns it without naming any module. Always published
 * (`{}` without command unions); a contract without it is stale and its module accepts no proposal.
 */
export const OntosMcpCommandActionsSchema = Schema.Record(
  nonEmpty,
  Schema.Array(ActionSlugSchema).check(Schema.isMinLength(1)),
);
export type OntosMcpCommandActions = typeof OntosMcpCommandActionsSchema.Type;

/** Decisions on the module's own AI change engine are a person's, never an agent proposal. */
const HUMAN_ONLY_COMMANDS: ReadonlySet<string> = new Set(['AiDecideChanges', 'AiRevertBatch']);

/** Slugs of the module's Actions whose command union accepts `tag` (empty: none). */
export const commandActionSlugsOf = (
  commandActions: OntosMcpCommandActions | undefined,
  tag: string,
): readonly string[] =>
  commandActions !== undefined && Object.hasOwn(commandActions, tag) ? (commandActions[tag] ?? []) : [];

/** The Action takes a command envelope `{ command, expectedRevision }` rather than its payload as is. */
export const isCommandUnionAction = (commandActions: OntosMcpCommandActions | undefined, actionSlug: string): boolean =>
  Object.values(commandActions ?? {}).some((slugs) => slugs.includes(actionSlug));

/** A payload that is itself a command envelope: a `command` object carrying a `_tag`, revision or not. */
const isCommandEnvelope = Schema.is(Schema.Struct({ command: Schema.Struct({ _tag: Schema.Json }) }));

/**
 * Whether `payload` may run as the module's named Action `actionSlug` as is. Only with the module's published
 * command map (an absent map is a stale contract: nothing is known, so nothing passes), only for an Action without a
 * command union, and never for a payload that wraps a command envelope itself: a command is valid only tagged, on
 * the Action whose published union owns its tag.
 */
export const isNamedActionPayload = (
  commandActions: OntosMcpCommandActions | undefined,
  actionSlug: string,
  payload: Readonly<Record<string, Schema.Json>>,
): boolean =>
  commandActions !== undefined &&
  Predicate.isUndefined(payload['_tag']) &&
  !isCommandEnvelope(payload) &&
  !isCommandUnionAction(commandActions, actionSlug);

/**
 * Whether an agent may propose `command` for the module's Action `actionSlug`: a tagged command only for an Action
 * whose published command union accepts that tag (never an AI change decision), an untagged payload only as a
 * {@link isNamedActionPayload}. A module without a published command map accepts no proposal.
 */
export const isProposableModuleCommand = (
  commandActions: OntosMcpCommandActions | undefined,
  actionSlug: string,
  command: Readonly<Record<string, Schema.Json>>,
): boolean => {
  const tag = command['_tag'];
  if (Predicate.isUndefined(tag)) {
    return isNamedActionPayload(commandActions, actionSlug, command);
  }
  return Match.value(tag).pipe(
    Match.when(
      Match.nonEmptyString,
      (value) => !HUMAN_ONLY_COMMANDS.has(value) && commandActionSlugsOf(commandActions, value).includes(actionSlug),
    ),
    Match.orElse(() => false),
  );
};

/**
 * The Action that runs a command the module supplied itself (undo plan, follow-up, AI change decision): `preferred`
 * when its command union accepts the tag, otherwise the only Action that does; undefined when none or several do.
 */
export const commandActionSlugOf = (
  commandActions: OntosMcpCommandActions | undefined,
  tag: string,
  preferred?: string,
): string | undefined => {
  const slugs = commandActionSlugsOf(commandActions, tag);
  if (preferred !== undefined && slugs.includes(preferred)) {
    return preferred;
  }
  return slugs.length === 1 ? slugs[0] : undefined;
};

export const OntosMcpContributionSchema = Schema.Struct({
  agentAdministrationPage: Schema.optionalKey(shellPagePath),
  approvalReview: Schema.optionalKey(OntosMcpApprovalReviewSchema),
  approvalsPage: Schema.optionalKey(OntosMcpApprovalsPageSchema),
  /** Proposals for this module may go to the platform approval queue („Ke schválení“). */
  approvals: Schema.Boolean,
  /** See {@link OntosMcpCommandActionsSchema}; absent only in a stale contract, whose module accepts no proposal. */
  commandActions: Schema.optionalKey(OntosMcpCommandActionsSchema),
  commandFieldLabels: Schema.optionalKey(OntosMcpCommandFieldLabelsSchema),
  description: OntosMcpTextSchema,
  /** Search words (Czech and English) for capability search. */
  keywords: Schema.String.check(Schema.isMaxLength(2000)),
  label: OntosMcpTextSchema,
  /**
   * Company-wide (Legal Entity) authorization relations an agent with write access to this module receives from the
   * company's role templates, because the module's Actions check them (e.g. a manager relation).
   */
  legalEntityWriteRelations: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/u)).pipe(
    Schema.Array,
    Schema.optionalKey,
  ),
  /** The module keeps its own AI change engine (`aiChanges`, AiDecideChanges, AiRevertBatch) the queue also shows. */
  ownProposalEngine: Schema.optionalKey(Schema.Boolean),
  /** Shell page of the module below `/<lang>`, e.g. `/<page>`. */
  page: Schema.optionalKey(shellPagePath),
  recordLinks: OntosMcpRecordLinkSchema.pipe(Schema.Array, Schema.optionalKey),
  revision: Schema.optionalKey(OntosMcpRevisionSchema),
  /** The module's tools, served as a separate digest-pinned artifact of the same release. */
  toolCatalog: OntosMcpToolCatalogReferenceSchema,
});
export type OntosMcpContribution = typeof OntosMcpContributionSchema.Type;

/** Title and optional description of one tool, authored by the vertical. */
export interface OntosMcpToolTextInput {
  readonly description?: OntosMcpText;
  /**
   * Offered to agents only through the generic tools, never as its own typed tool: system, import and recovery steps
   * that would only crowd the connection's typed-tool budget. Rights are unchanged.
   */
  readonly genericOnly?: boolean;
  readonly title: OntosMcpText;
}

/** A command or named Action offered as a write tool. */
export interface OntosMcpWriteInput extends OntosMcpToolTextInput {
  readonly agentProposalOnly?: boolean;
  readonly destructive?: boolean;
  readonly liveRight?: string;
  readonly referenceAudiences?: readonly string[];
}

/** Selects an existing published Action when a command variant belongs to more than one Action. */
export interface OntosMcpCommandInput extends OntosMcpWriteInput {
  readonly actionSlug?: string;
}

/** Explicitly not offered to agents (approval plumbing, maintenance, internal recovery). */
export const OntosMcpHidden = 'hidden' as const;

/**
 * What a vertical authors. Every read (`/reads/<slug>` of its public APIs), every variant of a command-union Action
 * and every other public Action must appear in `reads`, `commands` or `actions`, either with texts or as
 * {@link OntosMcpHidden}; the contract generator fails otherwise.
 */
export interface OntosMcpContributionInput {
  readonly actions?: Readonly<Record<string, OntosMcpWriteInput | typeof OntosMcpHidden>>;
  /** Module-owned page showing an agent’s identity and company grants; accepts `?agent=<principalId>`. */
  readonly agentAdministrationPage?: string;
  /** Read slug of the module's agent review read (see {@link OntosMcpApprovalReviewSchema}). */
  readonly approvalReview?: { readonly privateRecords?: boolean; readonly read: string };
  readonly approvals: boolean;
  /** See {@link OntosMcpApprovalsPageSchema}; needs `ownProposalEngine`. */
  readonly approvalsPage?: OntosMcpApprovalsPage;
  /** See {@link OntosMcpCommandFieldLabelsSchema}; needs `approvals`. */
  readonly commandFieldLabels?: OntosMcpCommandFieldLabels;
  readonly commands?: Readonly<Record<string, OntosMcpCommandInput | typeof OntosMcpHidden>>;
  readonly description: OntosMcpText;
  readonly keywords: string;
  readonly label: OntosMcpText;
  /** See {@link OntosMcpContributionSchema} `legalEntityWriteRelations`. */
  readonly legalEntityWriteRelations?: readonly string[];
  readonly ownProposalEngine?: boolean;
  readonly page?: string;
  readonly reads: Readonly<Record<string, OntosMcpToolTextInput | typeof OntosMcpHidden>>;
  readonly recordLinks?: readonly OntosMcpRecordLink[];
  readonly revision?: {
    readonly field?: string;
    readonly fieldsByCommandPrefix?: readonly { readonly field: string; readonly prefix: string }[];
    readonly query?: Readonly<Record<string, Schema.Json>>;
    /** Read slug, e.g. `records`. */
    readonly read: string;
  };
}

// Import-time authoring checks require nonempty text; the serialized codec applies its length limit.
const RequiredMcpTextSchema = Schema.Struct({ cs: nonEmpty, en: nonEmpty });
const isText = Schema.is(RequiredMcpTextSchema);
const isActionSlug = Schema.is(ActionSlugSchema);

class OntosMcpContributionError extends Schema.TaggedError<OntosMcpContributionError>()('OntosMcpContributionError', {
  message: Schema.String,
}) {}

const fail = (message: string): never => {
  throw new OntosMcpContributionError({ message });
};

const validateToolTexts = (input: OntosMcpContributionInput): void => {
  for (const [group, entries] of [
    ['reads', input.reads],
    ['commands', input.commands ?? {}],
    ['actions', input.actions ?? {}],
  ] as const) {
    for (const [key, entry] of Object.entries(entries)) {
      if (entry !== OntosMcpHidden && !isText(entry.title)) {
        fail(`MCP ${group}.${key} needs a Czech and English title`);
      }
      if (entry !== OntosMcpHidden && entry.description !== undefined && !isText(entry.description)) {
        fail(`MCP ${group}.${key} description needs Czech and English text`);
      }
    }
  }
  for (const [tag, entry] of Object.entries(input.commands ?? {})) {
    if (entry !== OntosMcpHidden && entry.actionSlug !== undefined && !isActionSlug(entry.actionSlug)) {
      fail(`MCP commands.${tag} actionSlug must be a canonical Action slug`);
    }
  }
};

/** Checks the authored texts early (at import), so a missing title fails the vertical's own tests. */
export const defineOntosMcpContribution = <const Input extends OntosMcpContributionInput>(input: Input): Input => {
  if (!isText(input.label) || !isText(input.description)) {
    fail('MCP contribution needs Czech and English label and description');
  }
  validateToolTexts(input);
  if (input.approvalReview !== undefined && !Object.hasOwn(input.reads, input.approvalReview.read)) {
    fail(`MCP approval review read ${input.approvalReview.read} is not one of the module's reads`);
  }
  if (input.approvalsPage !== undefined && input.ownProposalEngine !== true) {
    fail('MCP approvals page needs ownProposalEngine');
  }
  if (input.approvalReview !== undefined && !input.approvals) {
    fail('MCP approval review needs approvals');
  }
  if (input.commandFieldLabels !== undefined && !input.approvals) {
    fail('MCP command field labels need approvals');
  }
  if (input.revision !== undefined && !Object.hasOwn(input.reads, input.revision.read)) {
    fail(`MCP revision read ${input.revision.read} is not one of the module's reads`);
  }
  if (input.recordLinks !== undefined) {
    if (input.revision === undefined) {
      fail('MCP record links need a declared records read');
    }
    Result.getOrThrow(Schema.decodeResult(Schema.Array(OntosMcpRecordLinkSchema))(input.recordLinks));
  }
  return Object.freeze(input);
};
