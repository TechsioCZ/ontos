import { assertI18nInstance } from '@modern-js/plugin-i18n/i18n';
import { defineRuntimeConfig } from '@modern-js/runtime';
import { createInstance } from 'i18next';

import csResource from '../locales/cs/storefront.json';
import enResource from '../locales/en/storefront.json';

const i18nInstance = createInstance();
assertI18nInstance(i18nInstance);

export default defineRuntimeConfig({
  i18n: {
    i18nInstance,
    initOptions: {
      defaultNS: 'storefront',
      fallbackLng: 'en',
      interpolation: {
        escapeValue: false,
      },
      ns: ['storefront'],
      resources: {
        cs: { storefront: csResource },
        en: { storefront: enResource },
      },
      supportedLngs: ['en', 'cs'],
    },
  },
  router: {
    framework: 'tanstack',
  },
});
