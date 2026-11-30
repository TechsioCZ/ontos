import {
  linkTo,
  paragraph,
  toUrl,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';

/*
 * The reference buying guide of #1457: two thermos flasks compared, how to look after them, a chart of an own test and
 * the questions customers ask. Every statement is the Tenant's own and invented for the tests.
 */

export const LAB_URL = 'https://lab.example/thermos-protocol';

export const QUESTION = 'Jak dlouho vydrží nápoj teplý?';
export const OTHER_PHRASING = 'Udrží termoska čaj teplý do večera?';

export const OWN_TEST = {
  conditions: 'Voda 95 °C, okolí 20 °C, zavřený uzávěr. Neplatí pro pobyt v mrazu.',
  method: 'Jeden kus od každého modelu, teploměr s přesností 0,5 °C.',
  testedOn: '2026-10-14',
} as const;

const reference = <Module extends string, Type extends string>(
  moduleId: Module,
  resourceType: Type,
  resourceId: string,
  tenantId: string,
) => ({ moduleId, resourceId, resourceType, tenantId });

export interface GuideRecords {
  /** The Core Media asset of the chart; Core never issued it. */
  readonly chartAssetId: string;
  readonly firstProductId: string;
  readonly secondProductId: string;
  readonly tenantId: string;
}

export const guideRefs = ({ chartAssetId, firstProductId, secondProductId, tenantId }: GuideRecords) => ({
  chart: reference('core.media', 'core.media.asset', chartAssetId, tenantId),
  first: reference('commerce.catalog', 'commerce.catalog.product', firstProductId, tenantId),
  second: reference('commerce.catalog', 'commerce.catalog.product', secondProductId, tenantId),
});

const productLink = <Product>(productRef: Product, anchor: string) =>
  linkTo({ productRef, type: 'product' as const }, anchor);

/** One edition of the guide. A later edition passes the words it corrects. */
export const buyingGuide = (records: GuideRecords, { intro = 'Která termoska udrží čaj teplý?' } = {}) => {
  const { chart, first, second } = guideRefs(records);
  return {
    attribution: {
      author: 'Jana Nováková',
      authorExperience: 'Deset sezon testuje outdoorové vybavení',
      factualUpdatedOn: '2026-10-20',
      method: 'Vlastní měření v dílně',
      sources: [{ link: { target: toUrl(LAB_URL), text: 'Protokol z měření' }, text: 'Dílenský deník' }],
      testedOn: OWN_TEST.testedOn,
    },
    blocks: [
      paragraph('intro', words(intro)),
      { blockId: 'compare-heading', level: 2, text: 'Srovnání', type: 'heading' },
      {
        blockId: 'compare',
        caption: [words('Naměřené hodnoty')],
        columns: [
          { header: 'Teplota po 12 hodinách', key: 'heat', unit: '°C' },
          { header: 'Hmotnost', key: 'weight', unit: 'g' },
        ],
        rows: [
          {
            cells: { heat: [words('62')], weight: [words('540')] },
            label: 'Termoska Alfa',
            rowId: 'alfa',
            subject: first,
          },
          {
            cells: { heat: [words('55')], weight: [words('410')] },
            label: 'Termoska Beta',
            rowId: 'beta',
            subject: second,
          },
        ],
        type: 'comparisonTable',
      },
      {
        alt: 'Sloupcový graf: po 12 hodinách má Alfa 62 °C a Beta 55 °C.',
        assetRef: chart,
        blockId: 'chart',
        dataBlockId: 'compare',
        summary: [words('Alfa drží teplo déle, Beta je lehčí.')],
        type: 'mediaPlacement',
      },
      {
        blockId: 'test',
        findings: [words('Po dvanácti hodinách měla Alfa 62 °C a Beta 55 °C.')],
        subjects: [first, second],
        type: 'testResult',
        ...OWN_TEST,
      },
      { blockId: 'care-heading', level: 2, text: 'Péče o termosku', type: 'heading' },
      {
        blockId: 'care',
        steps: [
          { spans: [words('Vypláchněte ji teplou vodou.')] },
          { spans: [words('Vyčistěte uzávěr kartáčkem.')] },
          { spans: [words('Nechte ji otevřenou vyschnout.')] },
        ],
        type: 'procedure',
      },
      {
        answer: [
          words('V našem testu zůstal čaj v '),
          productLink(first, 'termosce Alfa'),
          words(' po dvanácti hodinách teplý (62 °C).'),
        ],
        blockId: 'how-long',
        otherPhrasings: [OTHER_PHRASING],
        question: QUESTION,
        subjects: [first],
        type: 'questionAnswer',
      },
    ],
    seo: {
      entries: [
        { field: 'title', text: 'Jak vybrat termosku' },
        { field: 'description', text: 'Srovnání dvou termosek podle vlastního měření.' },
        { field: 'summary', subjects: [first, second], text: 'Alfa drží teplo déle, Beta je lehčí.' },
        { field: 'description', subjects: [second], text: 'Beta: lehká termoska na krátké túry.' },
      ],
      publisher: { about: 'Prodejna outdoorového vybavení', name: 'Dílna a spol.' },
    },
    title: 'Jak vybrat termosku',
  };
};
