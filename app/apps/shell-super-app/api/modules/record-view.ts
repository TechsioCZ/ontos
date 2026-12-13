import type { ShellRecordView } from '@app/core-runtime';
import { coreSearchDisplayTitle } from '@app/core-runtime/search/structured/contracts';
import { Option, Schema } from 'effect';

const isJsonObject = Schema.is(Schema.JsonObject);
const asJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json));
const isText = Schema.is(Schema.String);
const isPlainValue = Schema.is(Schema.Union([Schema.Finite, Schema.Boolean]));

/** The value at a dotted path of an answer: `0` and `last` select the first and the last item of a list. */
const at = (answer: Schema.Json, path: string | undefined): Schema.Json | undefined => {
  let current: Schema.Json | undefined = answer;
  for (const segment of path?.split('.') ?? []) {
    if (current === undefined) {
      return undefined;
    }
    const items = Option.getOrUndefined(asJsonArray(current));
    if (items === undefined) {
      current = isJsonObject(current) ? current[segment] : undefined;
    } else {
      current = segment === 'last' ? items.at(-1) : items.at(segment === '0' ? 0 : items.length);
    }
  }
  return current;
};

/** Keys that only say where a record lives, never what it says. */
const structuralKeys = new Set(['moduleId', 'resourceType', 'tenantId']);
const MAX_FIELDS = 60;
const MAX_DEPTH = 3;
const MAX_VALUE = 2000;
const MAX_LABEL = 300;

const humanize = (key: string): string => {
  const words = key
    .replaceAll(/(?<lower>[a-z0-9])(?<upper>[A-Z])/gu, '$<lower> $<upper>')
    .replaceAll(/[_-]+/gu, ' ')
    .toLowerCase();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

/** The text of a plain value; none for an empty text, an object, a list or null. */
const plainText = (value: Schema.Json | undefined): string | undefined => {
  if (isText(value)) {
    return value.trim().length === 0 ? undefined : value;
  }
  return isPlainValue(value) ? String(value) : undefined;
};

interface RecordViewField {
  readonly label: string;
  readonly value: string;
}

/** Every plain field of the record the read returned: nested objects as labelled paths, a list of plain values joined. */
const fieldsOf = (record: Schema.JsonObject, title: string | undefined): readonly RecordViewField[] => {
  const fields: RecordViewField[] = [];
  const visit = (value: Schema.JsonObject, prefix: readonly string[]) => {
    for (const key of Object.keys(value).toSorted()) {
      const path = [...prefix, key];
      const item = value[key];
      if (fields.length >= MAX_FIELDS || structuralKeys.has(key) || path.join('.') === title) {
        continue;
      }
      const items = Option.getOrUndefined(asJsonArray(item));
      const text = items === undefined ? plainText(item) : items.flatMap((entry) => plainText(entry) ?? []).join(', ');
      if (text !== undefined && text.length > 0) {
        fields.push({ label: path.map(humanize).join(' › ').slice(0, MAX_LABEL), value: text.slice(0, MAX_VALUE) });
      } else if (isJsonObject(item) && path.length < MAX_DEPTH) {
        visit(item, path);
      }
    }
  };
  visit(record, []);
  return fields;
};

/**
 * The record view of an owner's detail answer: the record at the declared place, titled by its declared field (the
 * resource type's label when the field is absent or withheld from the caller), with every other plain field the read
 * returned. None when the answer holds no record there.
 */
export const recordViewDetail = (
  answer: Schema.Json,
  view: ShellRecordView,
  label: string,
): Option.Option<{ readonly fields: readonly RecordViewField[]; readonly title: string }> => {
  const record = at(answer, view.record);
  if (!isJsonObject(record)) {
    return Option.none();
  }
  return Option.some({
    fields: fieldsOf(record, view.title),
    title: coreSearchDisplayTitle(plainText(at(record, view.title)) ?? label),
  });
};
