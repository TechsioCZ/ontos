import { assertI18nInstance } from '@modern-js/plugin-i18n/i18n';
import { defineRuntimeConfig } from '@modern-js/runtime';
import { createInstance } from 'i18next';

import csBase from '../locales/cs/facility-operations.json';
import enBase from '../locales/en/facility-operations.json';
import { withCsAgendaResources, withEnAgendaResources } from './i18n/resources.ts';
import { ultramodernRouteNamespace } from './routes/ultramodern-route-metadata';

const i18nInstance = createInstance();
assertI18nInstance(i18nInstance);
const resources = {
  cs: { [ultramodernRouteNamespace]: withCsAgendaResources(csBase) },
  en: { [ultramodernRouteNamespace]: withEnAgendaResources(enBase) },
} as const;

export default defineRuntimeConfig({
  i18n: {
    i18nInstance,
    initOptions: {
      defaultNS: ultramodernRouteNamespace,
      fallbackLng: 'en',
      interpolation: {
        escapeValue: false,
      },
      ns: [ultramodernRouteNamespace, 'translation'],
      resources,
      supportedLngs: ['en', 'cs'],
    },
  },

  router: {
    framework: 'tanstack',
  },
});
