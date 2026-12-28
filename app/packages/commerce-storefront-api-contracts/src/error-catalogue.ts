import { Schema } from 'effect';

/**
 * Versioned public error and notice catalogue of the Commerce Storefront API (#1422, #1423, #1425).
 *
 * `csCZ` and `statuses` are contract. A storefront localizes by `messageKey`; it never derives a
 * meaning from the HTTP status alone. `wording: 'specified'` is a text the three issues define or the
 * product owner approved; `wording: 'proposed'` marks a code whose text still needs product-owner approval.
 */
export const STOREFRONT_ERROR_CATALOGUE_VERSION = '1';

/** The next safe step. None of these allows a client to send a change again as a new intent. */
export const StorefrontRecoverySchema = Schema.Literals([
  'CORRECT_REQUEST',
  'FOLLOW_OWNER_RECOVERY',
  'NONE',
  'OWNER_RECONCILIATION',
  'REDUCE_REQUEST',
  'REFRESH_APPLICATION_CREDENTIAL',
  'REFRESH_GOVERNED_READS',
  'RETRY_AFTER_DELAY',
  'RETRY_READ',
  'SELECT_CONTEXT',
  'SIGN_IN',
]);
export type StorefrontRecovery = typeof StorefrontRecoverySchema.Type;

/** `owner`: whether the same request may be repeated is stated by the owner's own answer. */
export const StorefrontRetrySchema = Schema.Literals(['no', 'owner', 'yes']);
export type StorefrontRetry = typeof StorefrontRetrySchema.Type;

interface ProblemEntry {
  readonly csCZ: string;
  readonly messageKey: string;
  readonly recovery: StorefrontRecovery;
  readonly retry: StorefrontRetry;
  readonly statuses: readonly [number, ...number[]];
  readonly wording: 'proposed' | 'specified';
}

const problem = <const Entry extends Omit<ProblemEntry, 'wording'>>(entry: Entry) => ({
  ...entry,
  wording: 'specified' as const,
});

const proposed = <const Entry extends Omit<ProblemEntry, 'wording'>>(entry: Entry) => ({
  ...entry,
  wording: 'proposed' as const,
});

export const storefrontProblemCatalogue = {
  ACTION_ALREADY_COMMITTED: problem({
    csCZ: 'Změna již byla provedena. Obnovte si aktuální údaje.',
    messageKey: 'storefront.action.alreadyCommitted',
    recovery: 'REFRESH_GOVERNED_READS',
    retry: 'no',
    statuses: [409],
  }),
  ACTION_APPROVAL_REQUIRED: problem({
    csCZ: 'Tato změna vyžaduje schválení.',
    messageKey: 'storefront.action.approvalRequired',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  ACTION_AUTHENTICATION_REQUIRED: problem({
    csCZ: 'Pro tuto změnu se prosím přihlaste.',
    messageKey: 'storefront.action.authenticationRequired',
    recovery: 'SIGN_IN',
    retry: 'no',
    statuses: [401],
  }),
  ACTION_COMMIT_UNCONFIRMED: problem({
    csCZ: 'Výsledek změny se nepodařilo potvrdit. Odešlete stejný požadavek znovu se stejným klíčem.',
    messageKey: 'storefront.action.commitUnconfirmed',
    recovery: 'RETRY_READ',
    retry: 'yes',
    statuses: [503],
  }),
  /** `422` is always the REST answer to the same key with another body; the owner's own `409` is restated as `422` and stays in the catalogue only as the owner's status. */
  ACTION_IDEMPOTENCY_CONFLICT: problem({
    csCZ: 'Tento požadavek už byl použit pro jinou změnu.',
    messageKey: 'storefront.action.idempotencyConflict',
    recovery: 'NONE',
    retry: 'no',
    statuses: [409, 422],
  }),
  ACTION_IDEMPOTENCY_KEY_REQUIRED: proposed({
    csCZ: 'Požadavek na změnu není úplný.',
    messageKey: 'storefront.action.idempotencyKeyRequired',
    recovery: 'CORRECT_REQUEST',
    retry: 'no',
    statuses: [428],
  }),
  ACTION_INVALID_INPUT: problem({
    csCZ: 'Některé zadané údaje nejsou platné. Zkontrolujte je prosím.',
    messageKey: 'storefront.action.invalidInput',
    recovery: 'CORRECT_REQUEST',
    retry: 'no',
    statuses: [400, 422],
  }),
  ACTION_PERMISSION_DENIED: problem({
    csCZ: 'K provedení této změny nemáte oprávnění.',
    messageKey: 'storefront.action.permissionDenied',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  ACTION_RATE_LIMITED: problem({
    csCZ: 'Bylo provedeno příliš mnoho požadavků. Zkuste to prosím později.',
    messageKey: 'storefront.action.rateLimited',
    recovery: 'RETRY_AFTER_DELAY',
    retry: 'owner',
    statuses: [429],
  }),
  /** `412` answers a stale `If-Match` of a versioned change; `409` answers a repeat of a refused versioned change and a change without `If-Match` that meets a stale revision. */
  ACTION_REVISION_CONFLICT: problem({
    csCZ: 'Údaje se mezitím změnily. Načtěte aktuální verzi a zkuste to znovu.',
    messageKey: 'storefront.action.revisionConflict',
    recovery: 'REFRESH_GOVERNED_READS',
    retry: 'no',
    statuses: [409, 412],
  }),
  ACTION_REVISION_REQUIRED: problem({
    csCZ: 'Změna musí uvádět verzi údajů, kterou mění. Načtěte aktuální údaje a zkuste to znovu.',
    messageKey: 'storefront.action.revisionRequired',
    recovery: 'REFRESH_GOVERNED_READS',
    retry: 'no',
    statuses: [428],
  }),
  ACTION_SERVICE_UNAVAILABLE: problem({
    csCZ: 'Změnu teď nelze zpracovat. Zkuste to prosím později.',
    messageKey: 'storefront.action.unavailable',
    recovery: 'FOLLOW_OWNER_RECOVERY',
    retry: 'owner',
    statuses: [503, 504],
  }),
  ASSORTMENT_VERIFICATION_UNAVAILABLE: problem({
    csCZ: 'Nabídku teď nelze ověřit. Zkuste to prosím později.',
    messageKey: 'storefront.assortment.verificationUnavailable',
    recovery: 'RETRY_READ',
    retry: 'yes',
    statuses: [503],
  }),
  AUTHORIZATION_UNAVAILABLE: problem({
    csCZ: 'Vaše oprávnění teď nelze ověřit.',
    messageKey: 'storefront.authorization.unavailable',
    recovery: 'RETRY_READ',
    retry: 'yes',
    statuses: [503],
  }),
  CONSENT_NOT_FOUND: problem({
    csCZ: 'Tento souhlas nelze změnit.',
    messageKey: 'storefront.consent.notFound',
    recovery: 'REFRESH_GOVERNED_READS',
    retry: 'no',
    statuses: [404],
  }),
  CONSENT_NOTICE_INVALID: problem({
    csCZ: 'Souhlas lze udělit jen s aktuálním poučením. Načtěte souhlasy znovu.',
    messageKey: 'storefront.consent.noticeInvalid',
    recovery: 'REFRESH_GOVERNED_READS',
    retry: 'no',
    statuses: [422],
  }),
  CONSENT_UPDATE_REJECTED: problem({
    csCZ: 'Tento souhlas se nepodařilo změnit. Zkontrolujte jeho aktuální stav.',
    messageKey: 'storefront.consent.updateRejected',
    recovery: 'REFRESH_GOVERNED_READS',
    retry: 'no',
    statuses: [422],
  }),
  CONTENT_CHANGES_RESTART_REQUIRED: problem({
    csCZ: 'Změny obsahu je potřeba načíst znovu od začátku.',
    messageKey: 'storefront.content.changesRestartRequired',
    recovery: 'REFRESH_GOVERNED_READS',
    retry: 'no',
    statuses: [409],
  }),
  CONTENT_LANGUAGE_MISSING: problem({
    csCZ: 'Tento obsah není v požadovaném jazyce k dispozici.',
    messageKey: 'storefront.content.languageMissing',
    recovery: 'NONE',
    retry: 'no',
    statuses: [404],
  }),
  CONTENT_NOT_FOUND: problem({
    csCZ: 'Požadovaný obsah není k dispozici.',
    messageKey: 'storefront.content.notFound',
    recovery: 'NONE',
    retry: 'no',
    statuses: [404],
  }),
  CONTENT_UNAVAILABLE: problem({
    csCZ: 'Obsah teď nelze načíst. Zkuste to prosím později.',
    messageKey: 'storefront.content.readUnavailable',
    recovery: 'RETRY_READ',
    retry: 'yes',
    statuses: [503],
  }),
  CUSTOMER_DATA_NOT_FOUND: proposed({
    csCZ: 'Požadované údaje nebyly nalezeny.',
    messageKey: 'storefront.customer.notFound',
    recovery: 'NONE',
    retry: 'no',
    statuses: [404],
  }),
  CUSTOMER_DATA_UNAVAILABLE: problem({
    csCZ: 'Vaše údaje teď nelze načíst. Zkuste to prosím později.',
    messageKey: 'storefront.customer.dataUnavailable',
    recovery: 'RETRY_READ',
    retry: 'yes',
    statuses: [503],
  }),
  CUSTOMER_ENROLLMENT_NOT_FOUND: proposed({
    csCZ: 'Registrace nebyla nalezena.',
    messageKey: 'storefront.enrollment.notFound',
    recovery: 'NONE',
    retry: 'no',
    statuses: [404],
  }),
  CUSTOMER_SESSION_EXPIRED: problem({
    csCZ: 'Platnost vašeho přihlášení vypršela. Přihlaste se prosím znovu.',
    messageKey: 'storefront.session.expired',
    recovery: 'SIGN_IN',
    retry: 'no',
    statuses: [401],
  }),
  CUSTOMER_SESSION_INVALID: proposed({
    csCZ: 'Přihlášení se nepodařilo ověřit. Přihlaste se prosím znovu.',
    messageKey: 'storefront.session.invalid',
    recovery: 'SIGN_IN',
    retry: 'no',
    statuses: [401],
  }),
  CUSTOMER_SESSION_REQUIRED: proposed({
    csCZ: 'Pro zobrazení se prosím přihlaste.',
    messageKey: 'storefront.session.required',
    recovery: 'SIGN_IN',
    retry: 'no',
    statuses: [401],
  }),
  INTERNAL_ERROR: problem({
    csCZ: 'Nastala neočekávaná chyba. Pro nahlášení použijte referenci požadavku.',
    messageKey: 'storefront.internal',
    recovery: 'NONE',
    retry: 'no',
    statuses: [500],
  }),
  INVITATION_EXPIRED: problem({
    csCZ: 'Platnost pozvánky vypršela.',
    messageKey: 'storefront.invitation.expired',
    recovery: 'NONE',
    retry: 'no',
    statuses: [422],
  }),
  INVITATION_NOT_AUTHORIZED: problem({
    csCZ: 'Nemáte oprávnění pozvat uživatele s požadovaným přístupem.',
    messageKey: 'storefront.invitation.notAuthorized',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  /** The secret is right, but the signed-in customer has no verified email address to compare with the invited one. */
  INVITATION_EMAIL_UNVERIFIED: problem({
    csCZ: 'Nejprve si prosím ověřte svou e-mailovou adresu, pak pozvánku přijměte.',
    messageKey: 'storefront.invitation.emailUnverified',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  /** Every invitation the presented secret does not open: unknown, revoked, used by someone else, or a wrong secret. */
  INVITATION_NOT_FOUND: problem({
    csCZ: 'Pozvánka nebyla nalezena nebo už není platná.',
    messageKey: 'storefront.invitation.notFound',
    recovery: 'NONE',
    retry: 'no',
    statuses: [404],
  }),
  /** The secret is right, but the signed-in customer's verified address is not the one the invitation was sent to. */
  INVITATION_RECIPIENT_MISMATCH: problem({
    csCZ: 'Pozvánka byla zaslána na jinou e-mailovou adresu, než se kterou jste přihlášeni.',
    messageKey: 'storefront.invitation.recipientMismatch',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  MARKET_SELECTION_REQUIRED: problem({
    csCZ: 'Vyberte prosím obchodní trh, pro který chcete pokračovat.',
    messageKey: 'storefront.market.selectionRequired',
    recovery: 'SELECT_CONTEXT',
    retry: 'no',
    statuses: [409],
  }),
  MARKET_UNAVAILABLE_FOR_SELECTION: proposed({
    csCZ: 'Pro zvolený výběr trh není dostupný.',
    messageKey: 'storefront.market.notAllowed',
    recovery: 'SELECT_CONTEXT',
    retry: 'no',
    statuses: [422],
  }),
  /** The request came from a browser origin the Storefront application's registration does not list (ADR-0039). */
  ORIGIN_NOT_ALLOWED: proposed({
    csCZ: 'Z tohoto webu není přístup k e-shopu povolen.',
    messageKey: 'storefront.app.originNotAllowed',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  OWNER_SERVICE_TIMEOUT: problem({
    csCZ: 'Požadované informace se nepodařilo načíst včas.',
    messageKey: 'storefront.owner.timeout',
    recovery: 'RETRY_READ',
    retry: 'yes',
    statuses: [504],
  }),
  /** Demo divergence: the Commerce Portal realm disabled the account (`portal-account-changes`). */
  PORTAL_ACCOUNT_DISABLED: proposed({
    csCZ: 'Tento účet je zablokovaný. Kontaktujte prosím podporu.',
    messageKey: 'storefront.portal.accountDisabled',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  /** Demo divergence: the Commerce Portal realm knows no account with this e-mail and password. */
  PORTAL_CREDENTIALS_INVALID: proposed({
    csCZ: 'E-mail nebo heslo není správné.',
    messageKey: 'storefront.portal.credentialsInvalid',
    recovery: 'CORRECT_REQUEST',
    retry: 'no',
    statuses: [401],
  }),
  /** Demo divergence: the current password of a password change is wrong. */
  PORTAL_CURRENT_PASSWORD_INVALID: proposed({
    csCZ: 'Současné heslo není správné.',
    messageKey: 'storefront.portal.currentPasswordInvalid',
    recovery: 'CORRECT_REQUEST',
    retry: 'no',
    statuses: [400],
  }),
  /** Demo divergence: the account's e-mail address is not verified yet, so the realm creates no session. */
  PORTAL_EMAIL_UNVERIFIED: proposed({
    csCZ: 'E-mailová adresa ještě není ověřená. Otevřete prosím odkaz z ověřovacího e-mailu.',
    messageKey: 'storefront.portal.emailUnverified',
    recovery: 'FOLLOW_OWNER_RECOVERY',
    retry: 'no',
    statuses: [403],
  }),
  /** Demo divergence: the one-time credential of a recovery or verification e-mail is used, expired or unknown. */
  PORTAL_LINK_INVALID: proposed({
    csCZ: 'Odkaz je neplatný nebo už vypršel. Vyžádejte si prosím nový.',
    messageKey: 'storefront.portal.linkInvalid',
    recovery: 'FOLLOW_OWNER_RECOVERY',
    retry: 'no',
    statuses: [400],
  }),
  /** Demo divergence: the account holds as many sessions as the realm allows; waiting does not clear it. */
  PORTAL_SESSION_LIMIT_REACHED: proposed({
    csCZ: 'Účet je přihlášený na příliš mnoha zařízeních. Odhlaste se prosím na některém z nich.',
    messageKey: 'storefront.portal.sessionLimitReached',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  PRODUCT_DATA_UNAVAILABLE: problem({
    csCZ: 'Informace o produktu se teď nepodařilo načíst. Zkuste to prosím znovu.',
    messageKey: 'storefront.product.dataUnavailable',
    recovery: 'RETRY_READ',
    retry: 'yes',
    statuses: [503],
  }),
  PRODUCT_NOT_FOUND_OR_VISIBLE: problem({
    csCZ: 'Produkt není dostupný.',
    messageKey: 'storefront.product.notFoundOrVisible',
    recovery: 'NONE',
    retry: 'no',
    statuses: [404],
  }),
  PROFILE_ACCESS_DENIED: problem({
    csCZ: 'K požadovaným údajům nemáte oprávnění.',
    messageKey: 'storefront.profile.accessDenied',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  PROFILE_RECONCILIATION_REQUIRED: problem({
    csCZ: 'Údaje profilu je potřeba ověřit, než bude možné pokračovat.',
    messageKey: 'storefront.profile.reconciliationRequired',
    recovery: 'OWNER_RECONCILIATION',
    retry: 'no',
    statuses: [409],
  }),
  REQUEST_INVALID: problem({
    csCZ: 'Požadavek obsahuje neplatné údaje.',
    messageKey: 'storefront.request.invalid',
    recovery: 'CORRECT_REQUEST',
    retry: 'no',
    statuses: [400],
  }),
  REQUEST_LIMIT_EXCEEDED: problem({
    csCZ: 'Bylo odesláno příliš mnoho požadavků. Zkuste to později.',
    messageKey: 'storefront.request.limitExceeded',
    recovery: 'RETRY_AFTER_DELAY',
    retry: 'yes',
    statuses: [429],
  }),
  REQUEST_TOO_LARGE: problem({
    csCZ: 'Požadavek překračuje povolenou velikost.',
    messageKey: 'storefront.request.tooLarge',
    recovery: 'REDUCE_REQUEST',
    retry: 'no',
    statuses: [413],
  }),
  SAVED_ADDRESS_RECONCILIATION_REQUIRED: problem({
    csCZ: 'Uloženou adresu je potřeba ověřit, než ji bude možné změnit.',
    messageKey: 'storefront.address.reconciliationRequired',
    recovery: 'OWNER_RECONCILIATION',
    retry: 'no',
    statuses: [422],
  }),
  SEARCH_RESTART_REQUIRED: proposed({
    csCZ: 'Výsledky hledání se mezitím změnily. Načtěte je prosím znovu od začátku.',
    messageKey: 'storefront.search.restartRequired',
    recovery: 'REFRESH_GOVERNED_READS',
    retry: 'no',
    statuses: [409],
  }),
  SEARCH_UNAVAILABLE: proposed({
    csCZ: 'Vyhledávání teď není k dispozici. Zkuste to prosím později.',
    messageKey: 'storefront.search.unavailable',
    recovery: 'RETRY_READ',
    retry: 'yes',
    statuses: [503],
  }),
  SELECTION_REQUIRED: proposed({
    csCZ: 'Máte více možností. Vyberte prosím, pro kterou chcete pokračovat.',
    messageKey: 'storefront.selection.required',
    recovery: 'SELECT_CONTEXT',
    retry: 'no',
    statuses: [409],
  }),
  STOREFRONT_AUTHENTICATION_FAILED: problem({
    csCZ: 'E-shop se nyní nemůže připojit k obchodní službě.',
    messageKey: 'storefront.app.authenticationFailed',
    recovery: 'REFRESH_APPLICATION_CREDENTIAL',
    retry: 'no',
    statuses: [401],
  }),
  STOREFRONT_CHANNEL_FORBIDDEN: proposed({
    csCZ: 'Tento prodejní kanál není pro e-shop povolen.',
    messageKey: 'storefront.app.channelForbidden',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  STOREFRONT_CONFIGURATION_UNAVAILABLE: proposed({
    csCZ: 'Služba teď není správně nastavena. Zkuste to prosím později.',
    messageKey: 'storefront.app.configurationUnavailable',
    recovery: 'RETRY_READ',
    retry: 'yes',
    statuses: [503],
  }),
  STOREFRONT_NOT_CURRENT: proposed({
    csCZ: 'E-shop teď není aktivní.',
    messageKey: 'storefront.app.notCurrent',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
  STOREFRONT_NOT_PERMITTED: proposed({
    csCZ: 'E-shop nemá k této operaci přístup.',
    messageKey: 'storefront.app.notPermitted',
    recovery: 'NONE',
    retry: 'no',
    statuses: [403],
  }),
} as const satisfies Record<string, ProblemEntry>;

export type StorefrontProblemCode = keyof typeof storefrontProblemCatalogue;

interface NoticeEntry {
  readonly component: 'availability' | 'content' | 'invitation' | 'price' | 'translation';
  readonly csCZ: string;
  readonly messageKey: string;
  readonly recovery: StorefrontRecovery;
  /** Whether the same read may be repeated. Never a permission to repeat a change. */
  readonly retryable: boolean;
  readonly severity: 'info' | 'warning';
}

/** Notices accompany a successful answer only; a failed operation is always Problem Details. */
export const storefrontNoticeCatalogue = {
  AVAILABILITY_INDETERMINATE: {
    component: 'availability',
    csCZ: 'Dostupnost produktu teď nelze ověřit.',
    messageKey: 'storefront.availability.indeterminate',
    recovery: 'RETRY_READ',
    retryable: true,
    severity: 'warning',
  },
  INVITATION_DELIVERY_UNCONFIRMED: {
    component: 'invitation',
    csCZ: 'Pozvánka byla vytvořena, ale její doručení zatím není potvrzené.',
    messageKey: 'storefront.invitation.deliveryUnconfirmed',
    recovery: 'NONE',
    retryable: false,
    severity: 'warning',
  },
  OPTIONAL_CONTENT_UNAVAILABLE: {
    component: 'content',
    csCZ: 'Doplňující informace se teď nepodařilo načíst.',
    messageKey: 'storefront.content.unavailable',
    recovery: 'RETRY_READ',
    retryable: true,
    severity: 'warning',
  },
  PRICE_CONFIGURATION_ERROR: {
    component: 'price',
    csCZ: 'Cenu pro tuto nabídku teď nemůžeme zobrazit.',
    messageKey: 'storefront.price.configurationError',
    recovery: 'NONE',
    retryable: false,
    severity: 'warning',
  },
  PRICE_CONTEXT_CONFLICT: {
    component: 'price',
    csCZ: 'Pro zvolený obchodní kontext nelze cenu určit. Zkontrolujte výběr.',
    messageKey: 'storefront.price.contextConflict',
    recovery: 'SELECT_CONTEXT',
    retryable: false,
    severity: 'warning',
  },
  PRICE_NOT_APPLICABLE: {
    component: 'price',
    csCZ: 'Pro tuto variantu nemáme dostupnou cenu.',
    messageKey: 'storefront.price.notApplicable',
    recovery: 'NONE',
    retryable: false,
    severity: 'info',
  },
  PRICE_STALE: {
    component: 'price',
    csCZ: 'Cena už nemusí být aktuální. Obnovte ji prosím.',
    messageKey: 'storefront.price.stale',
    recovery: 'RETRY_READ',
    retryable: true,
    severity: 'warning',
  },
  PRICE_TEMPORARILY_UNAVAILABLE: {
    component: 'price',
    csCZ: 'Cenu teď nelze ověřit. Zkuste to prosím později.',
    messageKey: 'storefront.price.temporarilyUnavailable',
    recovery: 'RETRY_READ',
    retryable: true,
    severity: 'warning',
  },
  PRODUCT_NOT_AVAILABLE: {
    component: 'availability',
    csCZ: 'Produkt není pro zvolený nákup dostupný.',
    messageKey: 'storefront.availability.notAvailable',
    recovery: 'NONE',
    retryable: false,
    severity: 'info',
  },
  PRODUCT_TRANSLATION_MISSING: {
    component: 'translation',
    csCZ: 'Popis produktu není v tomto jazyce k dispozici.',
    messageKey: 'storefront.product.translationMissing',
    recovery: 'NONE',
    retryable: false,
    severity: 'info',
  },
} as const satisfies Record<string, NoticeEntry>;

export type StorefrontNoticeCode = keyof typeof storefrontNoticeCatalogue;

/** A parked change is neither an error nor a committed change (#1423). */
export const storefrontProposalAcceptance = {
  csCZ: 'Požadavek byl přijat k posouzení.',
  messageKey: 'storefront.action.proposalAccepted',
} as const;
