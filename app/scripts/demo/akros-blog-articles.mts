/*
 * The AKROS demo blog articles as Content documents: one ARTICLE per entry, a variant per language, selected for the
 * use `blog-<slug>` that the AKROS storefront renders at `/blog/<slug>` (app/akros-storefront/src/ontos/articles.ts).
 * The first paragraph is the perex; SEO title and description are the page's metadata.
 */

import { Schema } from 'effect';

/** The market languages the AKROS demo articles are written in. */
export const ArticleLanguageSchema = Schema.Literals(['cs', 'en', 'sk']);
export type ArticleLanguage = typeof ArticleLanguageSchema.Type;

interface ArticleText {
  readonly body: readonly (
    | { readonly heading: string }
    | { readonly items: readonly string[] }
    | { readonly paragraph: string }
  )[];
  readonly perex: string;
  readonly seoDescription: string;
  readonly seoTitle: string;
  readonly title: string;
}

export interface BlogArticle {
  readonly internalName: string;
  readonly slug: string;
  readonly texts: Readonly<Record<ArticleLanguage, ArticleText>>;
}

export const AKROS_BLOG_ARTICLES: readonly BlogArticle[] = [
  {
    internalName: 'Blog: šrouby pro venkovní použití',
    slug: 'srouby-pro-venkovni-pouziti',
    texts: {
      cs: {
        body: [
          { heading: 'Nerez A2, nebo A4?' },
          {
            paragraph:
              'Nerezová ocel A2 stačí pro běžné venkovní prostředí. U moře, bazénu nebo v místech, kde se solí silnice, volte kyselinovzdornou ocel A4.',
          },
          {
            items: [
              'Pergoly a ploty: nerez A2 nebo žárově zinkovaná ocel',
              'Terasy u bazénu a na pobřeží: nerez A4',
              'Fasády: nerez A4 s podložkou proti galvanické korozi',
            ],
          },
          { heading: 'Na co nezapomenout' },
          {
            paragraph:
              'Nekombinujte nerezové šrouby s pozinkovanými podložkami. Rozdílné kovy spolu ve vlhku reagují a spoj koroduje.',
          },
        ],
        perex:
          'Venkovní konstrukce vyžadují materiály, které odolají dešti i mrazu. Připravili jsme přehled, jak vybrat správný spojovací materiál.',
        seoDescription: 'Jak vybrat šrouby pro venkovní použití: nerez A2 nebo A4, zinkování a galvanická koroze.',
        seoTitle: 'Šrouby pro venkovní použití: nerez A2 vs. A4',
        title: 'Jak vybrat správný šroub pro venkovní použití',
      },
      en: {
        body: [
          { heading: 'Stainless A2 or A4?' },
          {
            paragraph:
              'A2 stainless steel is enough for ordinary outdoor conditions. By the sea, next to a pool or where roads are salted, choose acid-resistant A4.',
          },
          {
            items: [
              'Pergolas and fences: A2 stainless or hot-dip galvanised steel',
              'Pool decks and coastal terraces: A4 stainless',
              'Facades: A4 stainless with a washer against galvanic corrosion',
            ],
          },
          { heading: 'What not to forget' },
          {
            paragraph:
              'Do not combine stainless screws with galvanised washers. Different metals react with each other in the wet and the joint corrodes.',
          },
        ],
        perex:
          'Outdoor structures need materials that withstand rain and frost. Here is how to choose the right fasteners.',
        seoDescription:
          'How to choose screws for outdoor use: A2 or A4 stainless steel, galvanising and galvanic corrosion.',
        seoTitle: 'Screws for outdoor use: A2 vs A4 stainless steel',
        title: 'How to choose the right screw for outdoor use',
      },
      sk: {
        body: [
          { heading: 'Nerez A2, alebo A4?' },
          {
            paragraph:
              'Nehrdzavejúca oceľ A2 stačí pre bežné vonkajšie prostredie. Pri mori, bazéne alebo tam, kde sa solia cesty, voľte kyselinovzdornú oceľ A4.',
          },
          {
            items: [
              'Pergoly a ploty: nerez A2 alebo žiarovo zinkovaná oceľ',
              'Terasy pri bazéne a na pobreží: nerez A4',
              'Fasády: nerez A4 s podložkou proti galvanickej korózii',
            ],
          },
          { heading: 'Na čo nezabudnúť' },
          {
            paragraph:
              'Nekombinujte nerezové skrutky s pozinkovanými podložkami. Rozdielne kovy spolu vo vlhku reagujú a spoj koroduje.',
          },
        ],
        perex:
          'Vonkajšie konštrukcie vyžadujú materiály, ktoré odolajú dažďu aj mrazu. Pripravili sme prehľad, ako vybrať správny spojovací materiál.',
        seoDescription: 'Ako vybrať skrutky na vonkajšie použitie: nerez A2 alebo A4, zinkovanie a galvanická korózia.',
        seoTitle: 'Skrutky na vonkajšie použitie: nerez A2 vs. A4',
        title: 'Ako vybrať správnu skrutku na vonkajšie použitie',
      },
    },
  },
  {
    internalName: 'Blog: utahovací momenty nerezových spojů',
    slug: 'utahovaci-momenty-nerezovych-spoju',
    texts: {
      cs: {
        body: [
          { heading: 'Proč se nerez zadírá' },
          {
            paragraph:
              'Nerezové závity mají sklon k zadírání: při velkém tření se povrchy za studena svaří. Šroub pak nejde povolit ani dotáhnout.',
          },
          {
            items: [
              'Utahujte pomalu a rovnoměrně, ideálně momentovým klíčem',
              'Použijte mazivo nebo pastu proti zadírání',
              'Šroub a matici ze stejné jakosti nerezu (například A2 s A2) vždy namažte',
            ],
          },
          {
            paragraph:
              'Orientační momenty pro šrouby A2-70: M6 přibližně 8 Nm, M8 přibližně 20 Nm, M10 přibližně 40 Nm. Vždy se řiďte údaji výrobce spoje.',
          },
        ],
        perex:
          'Přetažení šroubu z nerezové oceli může způsobit jeho zadření. Poradíme, jak bezpečně utahovat běžné závity M6 až M10.',
        seoDescription: 'Utahovací momenty nerezových šroubů A2 a A4 a jak zabránit zadření závitu.',
        seoTitle: 'Utahovací momenty nerezových spojů',
        title: 'Správné utahovací momenty pro nerezové spoje',
      },
      en: {
        body: [
          { heading: 'Why stainless steel galls' },
          {
            paragraph:
              'Stainless threads tend to gall: under high friction the surfaces cold-weld together. The screw then can neither be loosened nor tightened.',
          },
          {
            items: [
              'Tighten slowly and evenly, ideally with a torque wrench',
              'Use a lubricant or an anti-seize paste',
              'Always lubricate a screw and nut of the same stainless grade (A2 with A2, for example)',
            ],
          },
          {
            paragraph:
              'Guide torques for A2-70 screws: M6 about 8 Nm, M8 about 20 Nm, M10 about 40 Nm. Always follow the joint manufacturer’s figures.',
          },
        ],
        perex:
          'Overtightening a stainless steel screw can make it seize. Here is how to tighten common M6 to M10 threads safely.',
        seoDescription: 'Tightening torques for A2 and A4 stainless screws and how to prevent thread galling.',
        seoTitle: 'Tightening torques for stainless joints',
        title: 'The right tightening torques for stainless joints',
      },
      sk: {
        body: [
          { heading: 'Prečo sa nerez zadiera' },
          {
            paragraph:
              'Nerezové závity majú sklon k zadieraniu: pri veľkom trení sa povrchy za studena zvaria. Skrutka potom nejde povoliť ani dotiahnuť.',
          },
          {
            items: [
              'Uťahujte pomaly a rovnomerne, ideálne momentovým kľúčom',
              'Použite mazivo alebo pastu proti zadieraniu',
              'Skrutku a maticu z rovnakej akosti nerezu (napríklad A2 s A2) vždy namažte',
            ],
          },
          {
            paragraph:
              'Orientačné momenty pre skrutky A2-70: M6 približne 8 Nm, M8 približne 20 Nm, M10 približne 40 Nm. Vždy sa riaďte údajmi výrobcu spoja.',
          },
        ],
        perex:
          'Pretiahnutie skrutky z nehrdzavejúcej ocele môže spôsobiť jej zadretie. Poradíme, ako bezpečne uťahovať bežné závity M6 až M10.',
        seoDescription: 'Uťahovacie momenty nerezových skrutiek A2 a A4 a ako zabrániť zadretiu závitu.',
        seoTitle: 'Uťahovacie momenty nerezových spojov',
        title: 'Správne uťahovacie momenty pre nerezové spoje',
      },
    },
  },
];

const words = (text: string) => [{ text, type: 'text' as const }];

/** One language of an article as the Content document `save-revision` takes. */
export const articleDocument = (text: ArticleText) => ({
  blocks: [
    { blockId: 'perex', spans: words(text.perex), type: 'paragraph' as const },
    ...text.body.map((block, position) => {
      const blockId = `b${position + 1}`;
      if ('heading' in block) {
        return { blockId, level: 2 as const, text: block.heading, type: 'heading' as const };
      }
      if ('items' in block) {
        return { blockId, items: block.items.map(words), type: 'bulletList' as const };
      }
      return { blockId, spans: words(block.paragraph), type: 'paragraph' as const };
    }),
  ],
  seo: {
    entries: [
      { field: 'title' as const, text: text.seoTitle },
      { field: 'description' as const, text: text.seoDescription },
    ],
  },
  title: text.title,
});

/** The Content use the storefront reads an article from. */
export const articleUseKey = (slug: string) => `blog-${slug}`;
