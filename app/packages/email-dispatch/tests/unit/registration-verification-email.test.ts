import { describe, expect, test } from 'effect-rstest';

import { registrationVerificationEmail } from '../../src/dispatcher/templates.ts';

const storefrontUrl = 'https://akros.example.test';
const loginUrl = `${storefrontUrl}/cs/prihlaseni`;
const csApprovedText = 'Dobrý den, vaši registraci jsme ověřili. Nyní se můžete přihlásit ke svému účtu.';
const csRejectedText =
  'Dobrý den, vaši registraci se nepodařilo ověřit. Pokud si myslíte, že jde o chybu, kontaktujte nás na akros@akros.cz.';

describe('registration verification e-mail', () => {
  test('approved result uses the exact AKROS subject, heading, copy and sign-in CTA', () => {
    const email = registrationVerificationEmail('APPROVED', { storefrontUrl });
    expect(email.subject).toBe('Registrace byla ověřena – AKROS');
    expect(email.html).toContain('Registrace byla ověřena');
    expect(email.html).toContain(csApprovedText);
    expect(email.html).toContain(`href="${loginUrl}"`);
    expect(email.html).toContain('>Přihlásit se</a>');
    expect(email.html).toContain('https://www.akros.cz/data/upload/images/assets/logo-1.png');
    expect(email.html).not.toContain('Registraci se nepodařilo ověřit');
    expect(email.text).toBe(`${csApprovedText}\n\nPřihlásit se: ${loginUrl}`);
  });

  test('rejected result uses the exact AKROS subject, heading and contact copy without a sign-in CTA', () => {
    const email = registrationVerificationEmail('REJECTED', { storefrontUrl });
    expect(email.subject).toBe('Registraci se nepodařilo ověřit – AKROS');
    expect(email.html).toContain('Registraci se nepodařilo ověřit');
    expect(email.html).toContain(csRejectedText);
    expect(email.html).not.toContain('Přihlásit se');
    expect(email.html).not.toContain('/cs/prihlaseni');
    expect(email.html).not.toContain(loginUrl);
    expect(email.html).toContain('mailto:akros@akros.cz');
    expect(email.text).toBe(csRejectedText);
  });

  test('normalizes a trailing slash in the storefront URL for the CTA link', () => {
    const email = registrationVerificationEmail('APPROVED', { storefrontUrl: `${storefrontUrl}/` });
    expect(email.html).toContain(`href="${loginUrl}"`);
    expect(email.text).toContain(loginUrl);
  });

  test('supports the storefront dictionaries in Slovak and English', () => {
    const sk = registrationVerificationEmail('APPROVED', { language: 'sk', storefrontUrl });
    expect(sk.subject).toBe('Registrácia bola overená – AKROS');
    expect(sk.html).toContain('Registrácia bola overená');
    expect(sk.html).toContain('Prihlásiť sa');
    expect(sk.html).toContain('>Prihlásiť sa</a>');
    expect(sk.text).toContain('vašu registráciu sme overili');

    const en = registrationVerificationEmail('REJECTED', { language: 'en', storefrontUrl });
    expect(en.subject).toBe('Registration could not be verified – AKROS');
    expect(en.html).toContain('Registration could not be verified');
    expect(en.html).not.toContain('Sign in');
    expect(en.text).toContain('we could not verify your registration');
  });
});
