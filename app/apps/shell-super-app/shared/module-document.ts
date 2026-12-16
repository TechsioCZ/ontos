import { Schema } from 'effect';

// Only the owner renders the page. Its document crosses the deployment boundary as
// inert markup data, never as an HTML string, a script or a component reference.
export const ModuleTag = Schema.Literals([
  'section',
  'div',
  'span',
  'h1',
  'h2',
  'p',
  'form',
  'label',
  'input',
  'textarea',
  'button',
]);
const attributes = new Set([
  'id',
  'class',
  'for',
  'type',
  'role',
  'name',
  'value',
  'disabled',
  'required',
  'novalidate',
  'tabindex',
  'inert',
  'style',
]);
const attribute = Schema.String.check(
  Schema.makeFilter(
    (name) => attributes.has(name) || /^(?:aria|data)-[a-z0-9-]+$/u.test(name) || 'Unsupported owner page attribute',
  ),
);
export interface ModuleElement {
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly (ModuleElement | string)[];
  readonly tag: typeof ModuleTag.Type;
}
export const ModuleElementSchema: Schema.Codec<ModuleElement> = Schema.Struct({
  attributes: Schema.Record(attribute, Schema.String).check(
    Schema.makeFilter(
      (attrs) => attrs['style'] === undefined || attrs['style'] === 'position:relative;' || 'Unsupported inline style',
    ),
  ),
  children: Schema.Array(Schema.Union([Schema.String, Schema.suspend(() => ModuleElementSchema)])),
  tag: ModuleTag,
}).annotate({ identifier: 'ModuleElement' });
