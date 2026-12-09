import { Schema } from 'effect';

/*
 * The released request and response schemas of the published routes, as a flat list of fields, and the rule that
 * decides whether a later schema still honours them (#1414 API-10 / BR-12: an internal change must not change the
 * public JSON without a review). The OpenAPI document is read as plain data, so this module stays free of the API.
 */

/** One field of a request or a success response, at a dotted path (`200.items[].productId`, `query.limit`). */
export interface StorefrontContractField {
  /** The values of an enumeration, sorted; empty when the field is not one. */
  readonly enum: readonly string[];
  /** Always present when the parent is present. Request: the client must send it. Response: the client may rely on it. */
  readonly required: boolean;
  /** The JSON types the field takes, sorted and joined with `|`, `null` included. */
  readonly type: string;
}

export interface StorefrontRouteContract {
  readonly method: string;
  readonly path: string;
  readonly request: Readonly<Record<string, StorefrontContractField>>;
  /** Every 2xx answer, its fields under `<status>.`. */
  readonly response: Readonly<Record<string, StorefrontContractField>>;
}

export interface StorefrontContractBaseline {
  readonly routes: Readonly<Record<string, StorefrontRouteContract>>;
  readonly version: string;
}

const directions = ['request', 'response'] as const;
type Direction = (typeof directions)[number];
type Fields = Map<string, StorefrontContractField>;

/** The part of a JSON Schema the baseline reads; anything else in the document is ignored. */
interface SchemaNode {
  readonly anyOf?: readonly SchemaNode[];
  readonly enum?: readonly (boolean | number | string | null)[];
  readonly items?: SchemaNode;
  readonly oneOf?: readonly SchemaNode[];
  readonly properties?: Readonly<Record<string, SchemaNode>>;
  readonly required?: readonly string[];
  readonly type?: readonly string[] | string;
}

const SchemaNodeSchema: Schema.Codec<SchemaNode> = Schema.Struct({
  anyOf: Schema.optionalKey(Schema.Array(Schema.suspend(() => SchemaNodeSchema))),
  enum: Schema.optionalKey(Schema.Array(Schema.Union([Schema.Boolean, Schema.Number, Schema.String, Schema.Null]))),
  items: Schema.optionalKey(Schema.suspend(() => SchemaNodeSchema)),
  oneOf: Schema.optionalKey(Schema.Array(Schema.suspend(() => SchemaNodeSchema))),
  properties: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.suspend(() => SchemaNodeSchema),
    ),
  ),
  required: Schema.optionalKey(Schema.Array(Schema.String)),
  type: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
});

const ContentSchema = Schema.Record(Schema.String, Schema.Struct({ schema: Schema.optionalKey(SchemaNodeSchema) }));

const OperationIdSchema = Schema.String.pipe(Schema.brand('OpenApiOperationId'));

const OperationSchema = Schema.Struct({
  operationId: Schema.optionalKey(OperationIdSchema),
  parameters: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        in: Schema.String,
        name: Schema.String,
        required: Schema.optionalKey(Schema.Boolean),
        schema: Schema.optionalKey(SchemaNodeSchema),
      }),
    ),
  ),
  requestBody: Schema.optionalKey(Schema.Struct({ content: Schema.optionalKey(ContentSchema) })),
  responses: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ content: Schema.optionalKey(ContentSchema) })),
  ),
});

/** An OpenAPI document as far as the baseline reads it: each path item holds its operations by lower-case method. */
const OpenApiDocumentSchema = Schema.Struct({
  paths: Schema.Record(
    Schema.String,
    Schema.Struct({
      delete: Schema.optionalKey(OperationSchema),
      get: Schema.optionalKey(OperationSchema),
      patch: Schema.optionalKey(OperationSchema),
      post: Schema.optionalKey(OperationSchema),
      put: Schema.optionalKey(OperationSchema),
    }),
  ),
});

export type OpenApiDocument = typeof OpenApiDocumentSchema.Type;

/** Reads the OpenAPI document of the mounted API; fails with a schema error when it is not one. */
export const decodeOpenApiDocument = Schema.decodeUnknownEffect(OpenApiDocumentSchema);

const sorted = (values: Iterable<string>): readonly string[] => [...new Set(values)].toSorted();

const typesOf = (node: SchemaNode): readonly string[] => {
  const alternatives = [...(node.anyOf ?? []), ...(node.oneOf ?? [])];
  return alternatives.length > 0 ? alternatives.flatMap(typesOf) : [node.type ?? []].flat();
};

const enumOf = (node: SchemaNode): readonly string[] => {
  const alternatives = [...(node.anyOf ?? []), ...(node.oneOf ?? [])];
  return alternatives.length > 0 ? alternatives.flatMap(enumOf) : (node.enum ?? []).map(String);
};

const fieldOf = (node: SchemaNode, required: boolean): StorefrontContractField => ({
  enum: sorted(enumOf(node)),
  required,
  type: sorted(typesOf(node)).join('|'),
});

/** A field found in some but not every alternative of a union cannot be relied on, and widens its types. */
const mergeAlternatives = (alternatives: readonly Fields[]): Fields => {
  const merged: Fields = new Map();
  for (const fields of alternatives) {
    for (const [path, field] of fields) {
      const seen = merged.get(path);
      merged.set(path, {
        enum: sorted([...(seen?.enum ?? []), ...field.enum]),
        required: (seen?.required ?? true) && field.required && alternatives.every((other) => other.has(path)),
        type: sorted([...(seen?.type.split('|') ?? []), ...field.type.split('|')]).join('|'),
      });
    }
  }
  return merged;
};

const collect = (node: SchemaNode, path: string, required: boolean, into: Fields): void => {
  const alternatives = [...(node.anyOf ?? []), ...(node.oneOf ?? [])];
  if (alternatives.length > 0) {
    const perAlternative = alternatives.map((alternative) => {
      const fields: Fields = new Map();
      collect(alternative, path, required, fields);
      return fields;
    });
    for (const [key, field] of mergeAlternatives(perAlternative)) {
      into.set(key, field);
    }
    return;
  }
  into.set(path, fieldOf(node, required));
  const requiredNames = new Set(node.required);
  for (const [name, child] of Object.entries(node.properties ?? {})) {
    collect(child, `${path}.${name}`, requiredNames.has(name), into);
  }
  if (node.items !== undefined) {
    collect(node.items, `${path}[]`, true, into);
  }
};

const jsonSchemaOf = (content: typeof ContentSchema.Type | undefined): SchemaNode | undefined =>
  Object.entries(content ?? {}).find(([type]) => type.includes('json'))?.[1].schema;

const recorded = (fields: Fields) =>
  Object.fromEntries([...fields].toSorted(([left], [right]) => left.localeCompare(right)));

type Operation = typeof OperationSchema.Type;

const requestOf = (operation: Operation): Fields => {
  const request: Fields = new Map();
  for (const parameter of operation.parameters ?? []) {
    request.set(
      `${parameter.in}.${parameter.name}`,
      fieldOf(parameter.schema ?? {}, parameter.in === 'path' || parameter.required === true),
    );
  }
  const body = jsonSchemaOf(operation.requestBody?.content);
  if (body !== undefined) {
    collect(body, 'body', true, request);
  }
  return request;
};

const responseOf = (operation: Operation): Fields => {
  const response: Fields = new Map();
  for (const [status, answer] of Object.entries(operation.responses ?? {})) {
    const schema = jsonSchemaOf(answer.content);
    if (status.startsWith('2') && schema !== undefined) {
      collect(schema, status, true, response);
    }
  }
  return response;
};

/** What each published route accepts and answers on success, from the OpenAPI document of the mounted API. */
export const describeStorefrontContract = (document: OpenApiDocument, version: string): StorefrontContractBaseline => {
  const routes = new Map<string, StorefrontRouteContract>();
  for (const [path, item] of Object.entries(document.paths)) {
    if (!path.startsWith('/storefront/v')) {
      continue;
    }
    for (const [method, operation] of Object.entries(item)) {
      routes.set(operation.operationId ?? `${method} ${path}`, {
        method: method.toUpperCase(),
        path,
        request: recorded(requestOf(operation)),
        response: recorded(responseOf(operation)),
      });
    }
  }
  return {
    routes: Object.fromEntries([...routes].toSorted(([left], [right]) => left.localeCompare(right))),
    version,
  };
};

const roots = new Set(['body', 'cookie', 'header', 'path', 'query']);
const parentOf = (field: string) =>
  field.endsWith('[]') ? field.slice(0, -2) : field.slice(0, field.lastIndexOf('.'));

/** What a released field may become without breaking the clients that rely on it. */
const fieldBreaks = (
  label: string,
  direction: Direction,
  released: StorefrontContractField,
  current: StorefrontContractField,
): readonly string[] => {
  const breaks: string[] = [];
  if (current.type !== released.type) {
    breaks.push(`${label} changed type from ${released.type} to ${current.type}`);
  }
  const dropped = released.enum.filter((value) => !current.enum.includes(value));
  const added = current.enum.filter((value) => !released.enum.includes(value));
  if (direction === 'request' && dropped.length > 0) {
    breaks.push(`${label} no longer accepts ${dropped.join(', ')}`);
  }
  if (direction === 'response' && released.enum.length > 0 && added.length > 0) {
    breaks.push(`${label} may now answer ${added.join(', ')}`);
  }
  if (direction === 'request' && !released.required && current.required) {
    breaks.push(`${label} was made required`);
  }
  if (direction === 'response' && released.required && !current.required) {
    breaks.push(`${label} was made optional`);
  }
  return breaks;
};

/** A new request field breaks a client only when it is required inside something the client already sends. */
const addedRequestBreaks = (routeKey: string, released: StorefrontRouteContract, current: StorefrontRouteContract) =>
  Object.entries(current.request).flatMap(([field, { required }]) => {
    const parent = parentOf(field);
    const added =
      required && released.request[field] === undefined && (roots.has(parent) || parent in released.request);
    return added ? [`${routeKey}: request field ${field} was added as required`] : [];
  });

const routeBreaks = (routeKey: string, released: StorefrontRouteContract, current: StorefrontRouteContract) => {
  const breaks: string[] = [];
  if (current.method !== released.method || current.path !== released.path) {
    breaks.push(`${routeKey}: moved from ${released.method} ${released.path} to ${current.method} ${current.path}`);
  }
  for (const direction of directions) {
    for (const [field, releasedField] of Object.entries(released[direction])) {
      const label = `${routeKey}: ${direction} field ${field}`;
      const currentField = current[direction][field];
      breaks.push(
        ...(currentField === undefined
          ? [`${label} was removed or renamed`]
          : fieldBreaks(label, direction, releasedField, currentField)),
      );
    }
  }
  return [...breaks, ...addedRequestBreaks(routeKey, released, current)];
};

/**
 * Every way the current routes break a released contract, each as a sentence. What breaks a client differs by
 * direction. A request field may not be removed, retyped, narrowed to fewer values, made required, or added as
 * required. A response field may not be removed, retyped, made optional, or given a value its clients do not know.
 * Adding an optional request field or any response field is compatible.
 */
export const storefrontContractBreaks = (
  released: StorefrontContractBaseline,
  current: StorefrontContractBaseline,
): readonly string[] =>
  Object.entries(released.routes).flatMap(([routeKey, route]) => {
    const now = current.routes[routeKey];
    return now === undefined ? [`${routeKey}: the route was removed`] : routeBreaks(routeKey, route, now);
  });
