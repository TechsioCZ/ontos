import { describe, expect, it } from 'effect-rstest';

import {
  STOREFRONT_ERROR_CATALOGUE_VERSION,
  storefrontNoticeCatalogue,
  storefrontProblemCatalogue,
  storefrontProposalAcceptance,
} from '../../src/index.ts';

// The cs-CZ texts are quoted from the GOLD tables of #1422, #1423 and #1425, or were approved by the product owner on
// 8 December 2026 for the REST Storefront API (ADR-0037); they are contract, not copy.
const specifiedProblemTexts = {
  // #1422
  ASSORTMENT_VERIFICATION_UNAVAILABLE: 'Nabídku teď nelze ověřit. Zkuste to prosím později.',
  CUSTOMER_DATA_UNAVAILABLE: 'Vaše údaje teď nelze načíst. Zkuste to prosím později.',
  PRODUCT_DATA_UNAVAILABLE: 'Informace o produktu se teď nepodařilo načíst. Zkuste to prosím znovu.',
  PRODUCT_NOT_FOUND_OR_VISIBLE: 'Produkt není dostupný.',
  PROFILE_ACCESS_DENIED: 'K požadovaným údajům nemáte oprávnění.',
  PROFILE_RECONCILIATION_REQUIRED: 'Údaje profilu je potřeba ověřit, než bude možné pokračovat.',
  // #1423
  ACTION_ALREADY_COMMITTED: 'Změna již byla provedena. Obnovte si aktuální údaje.',
  ACTION_APPROVAL_REQUIRED: 'Tato změna vyžaduje schválení.',
  ACTION_AUTHENTICATION_REQUIRED: 'Pro tuto změnu se prosím přihlaste.',
  // Approved by the product owner on 8 December 2026: a change is repeated as the same request (ADR-0037).
  ACTION_COMMIT_UNCONFIRMED:
    'Výsledek změny se nepodařilo potvrdit. Odešlete stejný požadavek znovu se stejným klíčem.',
  ACTION_IDEMPOTENCY_CONFLICT: 'Tento požadavek už byl použit pro jinou změnu.',
  ACTION_INVALID_INPUT: 'Některé zadané údaje nejsou platné. Zkontrolujte je prosím.',
  ACTION_PERMISSION_DENIED: 'K provedení této změny nemáte oprávnění.',
  ACTION_RATE_LIMITED: 'Bylo provedeno příliš mnoho požadavků. Zkuste to prosím později.',
  ACTION_REVISION_CONFLICT: 'Údaje se mezitím změnily. Načtěte aktuální verzi a zkuste to znovu.',
  ACTION_SERVICE_UNAVAILABLE: 'Změnu teď nelze zpracovat. Zkuste to prosím později.',
  CONSENT_UPDATE_REJECTED: 'Tento souhlas se nepodařilo změnit. Zkontrolujte jeho aktuální stav.',
  INVITATION_EXPIRED: 'Platnost pozvánky vypršela.',
  INVITATION_NOT_AUTHORIZED: 'Nemáte oprávnění pozvat uživatele s požadovaným přístupem.',
  SAVED_ADDRESS_RECONCILIATION_REQUIRED: 'Uloženou adresu je potřeba ověřit, než ji bude možné změnit.',
  // #1425
  AUTHORIZATION_UNAVAILABLE: 'Vaše oprávnění teď nelze ověřit.',
  CUSTOMER_SESSION_EXPIRED: 'Platnost vašeho přihlášení vypršela. Přihlaste se prosím znovu.',
  INTERNAL_ERROR: 'Nastala neočekávaná chyba. Pro nahlášení použijte referenci požadavku.',
  MARKET_SELECTION_REQUIRED: 'Vyberte prosím obchodní trh, pro který chcete pokračovat.',
  OWNER_SERVICE_TIMEOUT: 'Požadované informace se nepodařilo načíst včas.',
  REQUEST_INVALID: 'Požadavek obsahuje neplatné údaje.',
  REQUEST_LIMIT_EXCEEDED: 'Bylo odesláno příliš mnoho požadavků. Zkuste to později.',
  REQUEST_TOO_LARGE: 'Požadavek překračuje povolenou velikost.',
  STOREFRONT_AUTHENTICATION_FAILED: 'E-shop se nyní nemůže připojit k obchodní službě.',
  // Approved by the product owner on 8 December 2026 (ADR-0037)
  ACTION_REVISION_REQUIRED: 'Změna musí uvádět verzi údajů, kterou mění. Načtěte aktuální údaje a zkuste to znovu.',
  CONTENT_CHANGES_RESTART_REQUIRED: 'Změny obsahu je potřeba načíst znovu od začátku.',
  CONTENT_LANGUAGE_MISSING: 'Tento obsah není v požadovaném jazyce k dispozici.',
  CONTENT_NOT_FOUND: 'Požadovaný obsah není k dispozici.',
  CONTENT_UNAVAILABLE: 'Obsah teď nelze načíst. Zkuste to prosím později.',
  // Approved by the product owner on 8 December 2026: own Consent and invitation acceptance (ADR-0037)
  CONSENT_NOT_FOUND: 'Tento souhlas nelze změnit.',
  CONSENT_NOTICE_INVALID: 'Souhlas lze udělit jen s aktuálním poučením. Načtěte souhlasy znovu.',
  INVITATION_EMAIL_UNVERIFIED: 'Nejprve si prosím ověřte svou e-mailovou adresu, pak pozvánku přijměte.',
  INVITATION_NOT_FOUND: 'Pozvánka nebyla nalezena nebo už není platná.',
  INVITATION_RECIPIENT_MISMATCH: 'Pozvánka byla zaslána na jinou e-mailovou adresu, než se kterou jste přihlášeni.',
};

const specifiedNoticeTexts = {
  AVAILABILITY_INDETERMINATE: 'Dostupnost produktu teď nelze ověřit.',
  INVITATION_DELIVERY_UNCONFIRMED: 'Pozvánka byla vytvořena, ale její doručení zatím není potvrzené.',
  OPTIONAL_CONTENT_UNAVAILABLE: 'Doplňující informace se teď nepodařilo načíst.',
  PRICE_CONFIGURATION_ERROR: 'Cenu pro tuto nabídku teď nemůžeme zobrazit.',
  PRICE_CONTEXT_CONFLICT: 'Pro zvolený obchodní kontext nelze cenu určit. Zkontrolujte výběr.',
  PRICE_NOT_APPLICABLE: 'Pro tuto variantu nemáme dostupnou cenu.',
  PRICE_STALE: 'Cena už nemusí být aktuální. Obnovte ji prosím.',
  PRICE_TEMPORARILY_UNAVAILABLE: 'Cenu teď nelze ověřit. Zkuste to prosím později.',
  PRODUCT_NOT_AVAILABLE: 'Produkt není pro zvolený nákup dostupný.',
  PRODUCT_TRANSLATION_MISSING: 'Popis produktu není v tomto jazyce k dispozici.',
};

const textsOf = (catalogue: Readonly<Record<string, { readonly csCZ: string }>>) =>
  Object.fromEntries(Object.entries(catalogue).map(([code, entry]) => [code, entry.csCZ]));

const rule = (code: keyof typeof storefrontProblemCatalogue) => {
  const { recovery, retry, statuses } = storefrontProblemCatalogue[code];
  return { recovery, retry, statuses };
};

describe('Commerce Storefront public error catalogue', () => {
  it('is versioned', () => {
    expect(STOREFRONT_ERROR_CATALOGUE_VERSION).toBe('1');
  });

  it('carries every specified problem code with its exact cs-CZ text', () => {
    expect(textsOf(storefrontProblemCatalogue)).toMatchObject(specifiedProblemTexts);
  });

  it('carries exactly the specified notices with their exact cs-CZ text', () => {
    expect(textsOf(storefrontNoticeCatalogue)).toEqual(specifiedNoticeTexts);
    expect(storefrontProposalAcceptance.csCZ).toBe('Požadavek byl přijat k posouzení.');
  });

  it('marks every code neither the three issues nor the product owner specified as proposed wording', () => {
    const proposed = Object.entries(storefrontProblemCatalogue)
      .filter(([, entry]) => entry.wording === 'proposed')
      .map(([code]) => code)
      .toSorted();
    const unspecified = Object.keys(storefrontProblemCatalogue)
      .filter((code) => !Object.hasOwn(specifiedProblemTexts, code))
      .toSorted();
    expect(proposed).toEqual(unspecified);
  });

  it('gives every code a unique stable message key', () => {
    const keys = [
      ...Object.values(storefrontProblemCatalogue),
      ...Object.values(storefrontNoticeCatalogue),
      storefrontProposalAcceptance,
    ].map((entry) => entry.messageKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((key) => /^storefront\.[a-z]+(?:\.[a-zA-Z]+)?$/u.test(key))).toBe(true);
  });

  it('keeps the specified statuses and recovery rules', () => {
    expect(rule('ACTION_ALREADY_COMMITTED')).toEqual({
      recovery: 'REFRESH_GOVERNED_READS',
      retry: 'no',
      statuses: [409],
    });
    expect(rule('ACTION_COMMIT_UNCONFIRMED')).toEqual({ recovery: 'RETRY_READ', retry: 'yes', statuses: [503] });
    expect(rule('ACTION_INVALID_INPUT').statuses).toEqual([400, 422]);
    expect(rule('ACTION_SERVICE_UNAVAILABLE')).toMatchObject({ retry: 'owner', statuses: [503, 504] });
    expect(rule('STOREFRONT_AUTHENTICATION_FAILED')).toMatchObject({
      recovery: 'REFRESH_APPLICATION_CREDENTIAL',
      statuses: [401],
    });
    expect(rule('CUSTOMER_SESSION_EXPIRED')).toMatchObject({ recovery: 'SIGN_IN', statuses: [401] });
    expect(rule('ACTION_PERMISSION_DENIED')).toMatchObject({ retry: 'no', statuses: [403] });
    expect(rule('REQUEST_TOO_LARGE').statuses).toEqual([413]);
    expect(rule('OWNER_SERVICE_TIMEOUT')).toMatchObject({ retry: 'yes', statuses: [504] });
    expect(rule('STOREFRONT_CONFIGURATION_UNAVAILABLE')).toEqual({
      recovery: 'RETRY_READ',
      retry: 'yes',
      statuses: [503],
    });
    // ADR-0037: the REST answers of a change; the earlier 409s stay for the routes not reshaped yet.
    expect(rule('ACTION_IDEMPOTENCY_CONFLICT')).toEqual({ recovery: 'NONE', retry: 'no', statuses: [409, 422] });
    expect(rule('ACTION_REVISION_CONFLICT')).toMatchObject({ retry: 'no', statuses: [409, 412] });
    expect(rule('ACTION_REVISION_REQUIRED')).toEqual({
      recovery: 'REFRESH_GOVERNED_READS',
      retry: 'no',
      statuses: [428],
    });
    expect(storefrontNoticeCatalogue.PRICE_NOT_APPLICABLE).toMatchObject({
      recovery: 'NONE',
      retryable: false,
      severity: 'info',
    });
    expect(storefrontNoticeCatalogue.PRICE_TEMPORARILY_UNAVAILABLE).toMatchObject({
      recovery: 'RETRY_READ',
      retryable: true,
      severity: 'warning',
    });
  });
});
