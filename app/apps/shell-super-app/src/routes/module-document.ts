import { Predicate } from 'effect';
import { createElement } from 'react';
import type { ReactNode } from 'react';
import type { ModuleElement } from '../../shared/module-document.ts';

const propertyNames = new Map(
  Object.entries({
    class: 'className',
    for: 'htmlFor',
    novalidate: 'noValidate',
    tabindex: 'tabIndex',
    value: 'defaultValue',
  }),
);
const flags = new Set(['disabled', 'required', 'inert', 'novalidate']);
export const renderElement = (node: ModuleElement | string): ReactNode => {
  if (Predicate.isString(node)) {
    return node;
  }
  const props = Object.fromEntries(
    Object.entries(node.attributes).map(([name, value]) => [
      propertyNames.get(name) ?? name,
      flags.has(name) ? true : value,
    ]),
  );
  if (node.attributes['style'] !== undefined) {
    return createElement(node.tag, { ...props, style: { position: 'relative' } }, ...node.children.map(renderElement));
  }
  return createElement(node.tag, props, ...node.children.map(renderElement));
};
