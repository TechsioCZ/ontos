import { Schema } from 'effect';
import type { OrderEmailLanguage } from './order-email-copy.ts';

export const RegistrationVerificationOutcomeSchema = Schema.Literals(['APPROVED', 'REJECTED']);
export type RegistrationVerificationOutcome = typeof RegistrationVerificationOutcomeSchema.Type;

interface RegistrationVerificationOutcomeCopy {
  readonly heading: string;
  readonly subject: string;
  readonly text: string;
}

export interface RegistrationVerificationEmailCopy {
  readonly approved: RegistrationVerificationOutcomeCopy & { readonly cta: string };
  readonly rejected: RegistrationVerificationOutcomeCopy;
}

const cs: RegistrationVerificationEmailCopy = {
  approved: {
    cta: 'Přihlásit se',
    heading: 'Registrace byla ověřena',
    subject: 'Registrace byla ověřena – AKROS',
    text: 'Dobrý den, vaši registraci jsme ověřili. Nyní se můžete přihlásit ke svému účtu.',
  },
  rejected: {
    heading: 'Registraci se nepodařilo ověřit',
    subject: 'Registraci se nepodařilo ověřit – AKROS',
    text: 'Dobrý den, vaši registraci se nepodařilo ověřit. Pokud si myslíte, že jde o chybu, kontaktujte nás na akros@akros.cz.',
  },
};

const en: RegistrationVerificationEmailCopy = {
  approved: {
    cta: 'Sign in',
    heading: 'Registration verified',
    subject: 'Registration verified – AKROS',
    text: 'Hello, we have verified your registration. You can now sign in to your account.',
  },
  rejected: {
    heading: 'Registration could not be verified',
    subject: 'Registration could not be verified – AKROS',
    text: 'Hello, we could not verify your registration. If you think this is a mistake, contact us at akros@akros.cz.',
  },
};

const sk: RegistrationVerificationEmailCopy = {
  approved: {
    cta: 'Prihlásiť sa',
    heading: 'Registrácia bola overená',
    subject: 'Registrácia bola overená – AKROS',
    text: 'Dobrý deň, vašu registráciu sme overili. Teraz sa môžete prihlásiť do svojho účtu.',
  },
  rejected: {
    heading: 'Registráciu sa nepodarilo overiť',
    subject: 'Registráciu sa nepodarilo overiť – AKROS',
    text: 'Dobrý deň, vašu registráciu sa nepodarilo overiť. Ak si myslíte, že ide o chybu, kontaktujte nás na akros@akros.cz.',
  },
};

export const registrationVerificationEmailCopy = {
  cs,
  en,
  sk,
} satisfies Readonly<Record<OrderEmailLanguage, RegistrationVerificationEmailCopy>>;
