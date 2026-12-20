import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { createInstance } from 'i18next';

import cs from '../../locales/cs/shell.json';
import en from '../../locales/en/shell.json';

const prefix = 'shell.agents';
const operatorNames = 'QA One, QA Two';
const agentLabel = 'QA Agent';
const messages = [
  { key: 'connections.operators.revoked', values: [] },
  { key: 'connections.operators.confirmDescription', values: [operatorNames] },
  { key: 'section.toast.revoked', values: [] },
  { key: 'section.audit.operatorsRevoked', values: [agentLabel] },
];
for (const language of ['cs', 'en']) {
  it.effect(`interpolates ${language} connection counts and identities across native plural categories`, () =>
    Effect.gen(function* connectionCountTranslations() {
      const i18n = createInstance();
      yield* Effect.promise(() =>
        i18n.init({
          defaultNS: 'shell',
          fallbackLng: false,
          initAsync: false,
          lng: language,
          ns: ['shell'],
          resources: { cs: { shell: cs }, en: { shell: en } },
        }),
      );
      for (const count of [0, 1, 2, 4, 5, 11, 1.5]) {
        for (const { key, values } of messages) {
          const rendered = i18n.t(`${prefix}.${key}`, { count, names: operatorNames, target: agentLabel });
          for (const value of [String(count), ...values]) {
            expect(rendered).toContain(value);
          }
        }
      }
    }),
  );
}
