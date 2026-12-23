const { env } = process.getBuiltinModule('node:process');
export const retailCase = 'Guest → Retail → Guest: exact price, unpriced Product and cleared suggestions';
export const businessCase = 'Buyer A and B: private visibility, shared totals and denied company';
const field = (key: string) => {
  const value = env[`STOREFRONT_LIVE_${key}`];
  if (value === undefined || !/\S/u.test(value)) {
    throw new Error(`BLOCKED: ${retailCase}; ${businessCase}: missing STOREFRONT_LIVE_${key}`);
  }
  return value;
};
const originOf = (key: string) => {
  const value = field(key);
  if (!URL.canParse(value) || new URL(value).origin !== value || !value.startsWith('https://')) {
    throw new Error(`BLOCKED: expected HTTPS origin for ${key}`);
  }
  return value;
};
const person = (prefix: string) => ({ email: field(`${prefix}EMAIL`), password: field(`${prefix}PASSWORD`) });
export const inputs = () => {
  const publicName = env['RUN_PRODUCT_NAME'];
  const path = field('LOGIN_PATH');
  if (publicName === undefined || !/\S/u.test(publicName) || !/^\/search(?:\?[^#]*)?$/u.test(path)) {
    throw new Error('BLOCKED: expected public RUN_PRODUCT_NAME and local /search login path');
  }
  const retail = {
    amount: field('AMOUNT'),
    currency: field('CURRENCY'),
    language: field('LANGUAGE'),
    origin: originOf('BASE_URL'),
    priced: field('PRICED_NAME'),
    publicName,
    query: field('QUERY'),
    shopper: person(''),
    unpriced: field('NO_PRICE_NAME'),
  };
  const business = {
    a: person('A_'),
    b: person('B_'),
    companyA: field('COMPANY'),
    companyB: field('OTHER_COMPANY'),
    hidden: field('PRIVATE_NAME'),
    language: field('B2B_LANGUAGE'),
    origin: originOf('B2B_BASE_URL'),
    privateWord: field('PRIVATE_QUERY'),
    query: field('B2B_QUERY'),
    shared: field('SHARED_NAME'),
  };
  if (
    retail.priced === retail.unpriced ||
    !/^\d+(?:\.\d+)?$/u.test(retail.amount) ||
    !/^[A-Z]{3}$/u.test(retail.currency)
  ) {
    throw new Error('BLOCKED: expected distinct Retail Products and decimal amount with currency');
  }
  if (
    business.origin === retail.origin ||
    business.a.email.toLowerCase() === business.b.email.toLowerCase() ||
    business.companyA === business.companyB ||
    business.hidden === business.shared ||
    business.hidden === publicName ||
    business.privateWord === business.query
  ) {
    throw new Error('BLOCKED: expected separate B2B shop, buyers, companies and private Product');
  }
  for (const shop of [retail, business]) {
    if (!/^(?:cs|en)(?:-[a-z0-9]+)*$/iu.test(shop.language)) {
      throw new Error('BLOCKED: expected Czech or English shop language');
    }
  }
  return { business, path, retail };
};

export const prepareSignedRun = () => {
  const { argv } = process.getBuiltinModule('node:process');
  if (
    env['DEBUG'] !== undefined ||
    env['PWDEBUG'] !== undefined ||
    env['NODE_DEBUG'] !== undefined ||
    (argv[2] === 'test' &&
      argv.slice(3).some((arg) => !['-c', '--config', 'playwright-signed.config.ts', '--list'].includes(arg)))
  ) {
    throw new Error('BLOCKED: use test -c playwright-signed.config.ts without filters, debugging or recording');
  }
  env['PLAYWRIGHT_NO_COPY_PROMPT'] = '1';
  inputs();
  return argv.includes('--list');
};
