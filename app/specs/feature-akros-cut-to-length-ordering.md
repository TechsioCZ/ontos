---
type: feature
status: in_progress
created: 2026-11-30
---

# Feature: AKROS — objednání profilů nařezaných na míru (#16)

## Feature Description

U vybraného produktu a konkrétní varianty nabídnout konfigurátor „Dělení profilů“: zákazník zvolí jednu délku dílu v mm a celočíselný počet stejných dílů. Dostane serverem ověřený rozpis materiálu, řezání a ceny s DPH a může vložit přesnou konfiguraci do košíku. Ta se zachová až do objednávky a podkladů pro její vyřízení.

Rozhodnutí D1–D6 níže určují podmínky pro potvrzení nabídky a zápis objednávky. Přípravu dialogu bez aktivního nákupu a ochranu stávajícího checkoutu lze ověřit nezávisle. Stav issue se tímto dokumentem nemění.

## User Story

As a zákazník AKROS
I want to objednat konkrétní počet profilů zkrácených na požadovanou délku
So that dostanu požadované díly a předem znám cenu materiálu i řezání.

## Problem Statement

Běžná objednávka množství nepopisuje požadovaný řez. Současný košík rozlišuje řádky podle produktu a varianty; dvě různé délky stejné varianty by bez změny identity sloučil. Stávající příkaz objednávky přijímá množství a očekávanou jednotkovou cenu, ale ne úplnou konfiguraci řezu. Pouhé přidání dialogu proto nestačí.

### Zdroje a ověřené chování

- [Issue #16](https://github.com/Koudy1996/Ontos_demo_Rousal/issues/16): modal po kliknutí na tlačítko s pravítkem, nastavitelná výrobní délka, krok dělení a cena řezu. Issue je otevřené, bez execution-status labelu. Uživatel schválil oddělený lokální pilot. Aktivace řezání u skutečných produktů zůstává součástí plánované realizace.
- [Obrázek přiložený k issue](https://github.com/user-attachments/assets/259c41a6-4660-4172-95d0-f5da94a9d000) a [odkazovaný vzor inerez.cz](https://www.inerez.cz/zbozi-nerezove-trubky-svarovane-laserem-en-10217-7-24008).
- [Přímo ověřený konfigurátor inerez.cz](https://www.inerez.cz/zbozi-trubka-svarovana-en-10217-7-1-4301-07-12x1-5-detail-162320), pozorování 2026-11-30: výrobní délka 6 000 mm, krok 1 000 mm, řez 10 Kč bez DPH, zobrazená přesnost −0/+2 mm. Nebyla odeslána objednávka.
- [Kontrolovaný produkt akros.cz](https://www.akros.cz/trubka-kruhova-svar-6-00x-1-00-mat-1-4301), znovu ověřeno 2026-12-01: SKU `3trks021000006010`, měrná jednotka m, minimum/krok na detailu 1 m a samostatná volba celého 6m balení. Skutečné vložení 2 m do [košíku](https://www.akros.cz/kosik-krok-1) zachovalo množství 2 a cenu řádku 94,09 Kč s DPH / 77,76 Kč bez DPH. Samostatně vyzkoušené celé balení vložilo 6 m za 282,27 Kč s DPH / 233,28 Kč bez DPH. V těchto průchodech nebyla položka či volba řezu ani odřezku; nákup 2 m sám neprokazuje dodání dvou 1m dílů. Nebyla odeslána objednávka a vlastní testovací košík byl vyprázdněn.
- Rozšířená kontrola 2026-12-02 zahrnula nákupní formuláře 762 variant v osmi produktových řadách a samostatné průchody košíkem u vybraných SKU. Nejmenší množství a krok běžného nákupu se podle varianty pohybovaly od 0,25 m do 3 m. Formuláře nabízely počet metrů a u části variant celé balení. Pole pro délku a počet řezaných dílů se v kontrolovaných formulářích neobjevilo.
- U čtvercové trubky `3trck021000600030` ukázal požadavek na 12 m rozpad na 6 m skladem a 6 m na dotaz. Tři samostatná přidání po 2 m skončila v jednom řádku za 6 m a 3 788,12 Kč s DPH bez položky řezání. Výsledek dokládá agregaci metráže v košíku. Z těchto údajů nelze určit, zda výroba dodá tři 2m díly z jedné tyče, s jakou tolerancí ani za kolik řezů. [Detail trubky](https://www.akros.cz/trubka-ctvercova-kartac-60x-60x3-0-mat-1-4301) · [Košík AKROS](https://www.akros.cz/kosik-krok-1)
- [Podmínky AKROS](https://www.akros.cz/obchodni-podminky), zkontrolováno 2026-12-01: uvádějí prodej po celých metrech pro trubky a jekly do jednoho rozměru 50 mm. Pro malé kruhové, čtvercové a šestihranné tyče vymezují výjimku prodeje v celé výrobní délce 3 m. Tato podmínka brání globálnímu odvození účtování libovolné metráže pro všechny produkty. Text neposkytl pravidlo předání zbytku ani konkrétní sazebník či algoritmus řezání.
- [Přijatý směr návrhu v Dessn](https://create.dessn.ai/w/kaiuwecze/akros/akros-narezani-na-miru-16-ns8k6prn?frameId=agent-49d31c8120a1605656bba840d8c42a14aedd069c): široký dialog, bílý základ a šedý konfigurační panel, pravítko přes celou šířku, parametry pod formulářem, kontakt vlevo dole a cena s CTA vpravo dole. Návrh určuje hierarchii; vizuální autorita je instalovaný UI kit.

### Ceník AKROS a první reálná varianta

- Kandidát `3trks021000006010` je svařovaná kruhová trubka Ø 6 × 1 mm. AKROS nabízí celé balení 6 m, běžný nákup po 1 m a materiál za 38,88 Kč/m bez DPH. Jeden metr je doložený krok běžného nákupu. Je to výchozí návrh pro konfigurátor této varianty; nejmenší délku samostatného dílu a krok objednání řezu ještě musí potvrdit výroba. [Detail trubky](https://www.akros.cz/trubka-kruhova-svar-6-00x-1-00-mat-1-4301)
- Ověření v anonymním prohlížeči na AKROS.cz. Při pokusu o přidání z detailu trubky prohlížeč odmítl 0,5 m kvůli minimu 1 m a 1,5 m kvůli kroku 1 m. Platné 2 m se přidaly za 94,09 Kč s DPH. Po editaci řádku v košíku a obnovení stránky se 0,5 m uložilo jako 1 m a 1,5 m jako 2 m. Detail a košík pracovaly s množstvím materiálu v metrech a neposkytly pole pro délku a počet jednotlivých řezaných dílů. Testovací řádek byl z košíku odstraněný. [Detail trubky](https://www.akros.cz/trubka-kruhova-svar-6-00x-1-00-mat-1-4301) · [Košík AKROS](https://www.akros.cz/kosik-krok-1)
- Veřejný ceník AKROS platný od 1. 3. 2026 uvádí u svařovaných trubek Ø 6–12 mm **30 Kč bez DPH za placený řez**. Poznámka pod tabulkou uvádí první řez zdarma pro trubky do uvedené hranice, takže se vztahuje i na Ø 6 mm. Pro dva díly po 1 000 mm z jedné 6m tyče při dvou fyzických řezech vychází podle tohoto pravidla 77,76 Kč za materiál a 30 Kč za jeden placený řez, dohromady 107,76 Kč bez DPH. Lokální pilot používá sazbu 30 Kč a přiřazuje jeden bezplatný řez každé spotřebované tyči. Ceník neuvádí, k čemu se první řez vztahuje. [Ceník řezání AKROS](https://www.akros.cz/cenik-rezani)
- Pro aktivaci zbývá potvrdit, zda se první řez zdarma počítá za objednávku, položku, nebo výrobní tyč, jaký prořez a toleranci garantuje výroba a jak sklad nebo Symmy doloží a rezervuje souvislé 6m kusy. Veřejná dostupnost v metrech počet celých tyčí neudává.

Ověřené cenové příklady referenčního produktu; nejde o cenová data AKROS:

| Délka × počet | Materiál za díl bez DPH | Účtované řezy | Celkem bez DPH | Celkem s DPH |
| ------------- | ----------------------: | ------------: | -------------: | -----------: |
| 1 000 mm × 1  |                67,17 Kč |             1 |       77,17 Kč |     93,37 Kč |
| 2 000 mm × 1  |               134,33 Kč |             1 |      144,33 Kč |    174,64 Kč |
| 2 000 mm × 2  |               134,33 Kč |             2 |      288,67 Kč |    349,29 Kč |
| 2 000 mm × 3  |               134,33 Kč |             2 |      423,00 Kč |    511,83 Kč |
| 6 000 mm × 1  |               403,00 Kč |             0 |      403,00 Kč |    487,63 Kč |
| 3 000 mm × 2  |               201,50 Kč |             1 |      413,00 Kč |    499,73 Kč |

Vzorek ukazuje účtování objednaných délek a potřebných řezů. Neprokazuje pravidlo pro více výrobních tyčí, prořez nebo předání zbytku. Počet řezů není obecně roven počtu objednaných dílů. Z dílčích zaokrouhlených zobrazených částek nelze odvodit přesný výpočet ceny; rozhodující jsou autoritativní nezaokrouhlené základy a pravidla zaokrouhlení vlastníka ceny.

Přímé porovnání na čtvercové trubce `3trck021000600030` na AKROS.cz potvrdilo dostupnost po dvou přidáních po 2 m (jeden řádek za 4 m, 2 525,42 Kč s DPH) i po třetím přidání (jeden řádek za 6 m, 3 788,12 Kč s DPH). iNerez u obou konfigurací zobrazil dva řezy a v košíku pro `3 × 2 000 mm` uchoval počet 3 ks a délku 2 m. [AKROS](https://www.akros.cz/trubka-ctvercova-kartac-60x-60x3-0-mat-1-4301) · [Konfigurátor iNerez](https://www.inerez.cz/zbozi-trubka-svarovana-en-10217-7-1-4301-07-12x1-5-detail-162320)

## Solution Statement

Rozšířit existující nákupní tok o přesnou konfiguraci délky a samostatně vyjádřený počet dílů. Server potvrdí přípustnost konfigurace, cenu a výrobní proveditelnost; klient zobrazuje výsledek a nepočítá závaznou cenu ani počet řezů.

Navržené MVP: jedna délka a počet stejných dílů na řádek, nejprve produkty prodávané v metrech. Další délku lze objednat samostatnou konfigurací. Víceřádkový optimalizátor, kg→m převod bez doloženého kontraktu a obecný výrobní plánovač nejsou součástí MVP. Omezení prototypu na jednu 6m tyč a jeho mock odpovědi se nesmí automaticky převzít do produkce.

### Upřesněný směr MVP po ověření AKROSu 2026-12-01

Uživatel požaduje vycházet především z akros.cz a issue #16, nikoli doplňovat nedoložené volby. Následující směr je pracovní návrh odvozený z tohoto zadání a z ověřeného běžného nákupu; nepředstavuje důkaz již existujícího konfigurátoru řezání AKROS:

- U výslovně způsobilých produktů prodávaných po metrech účtovat součet objednaných délek a samostatně potvrzené řezání. Příklad `2 ks × 1 000 mm` znamená materiál za 2 m, nikoli automaticky 6 m. Počet a cena řezů musí vycházet z potvrzeného serverového pravidla. Ceny z běžného nákupu nejsou ceníkem řezání; nezaokrouhlovat výpočet přes zobrazenou jednotkovou cenu 47,04 Kč.
- Produkty prodávané pouze v celé výrobní délce do tohoto MVP automaticky nezařazovat. Vlastní omezení varianty a prodejní minimum zachovat; požadavek vyžadující jiné účtování nemá potichu přepsat zvolené 2 m na celou tyč.
- Nezavádět zákaznickou volbu přibalení odřezku ani automatický další řádek košíku či objednávky. Jeho nepřítomnost na webu není důkaz fyzického nakládání se zbytkem; objednávka jej proto neslibuje a nepřisuzuje zákazníkovi.
- V administraci spravovat u způsobilé varianty především aktivaci řezání a parametry z issue: výrobní délku, krok dělení a cenu řezu, navázané na potvrzená výrobní/cenová pravidla. V objednávce zobrazit variantu, `2 ks × 1 000 mm`, součet 2 m a cenový rozpis materiálu/řezání. MVP nezavádí nový samostatný registr odřezků ani skladové SKU pro zbytek. Tím není povoleno odhadovat fyzickou spotřebu nebo automaticky vracet zbytek do disponibilního skladu; garance fyzického plnění se řeší u D2/D6.

Podklady a screenshoty skutečného košíku jsou v `.codex/reports/akros-cut-length-research-20261201/`. Zbývající výrobní a kontraktové nejasnosti D2–D6 tímto ověřením nezmizely.

Uživatel tento produktový směr následně potvrdil. Potvrzení neurčuje odlišnou technickou architekturu. První kontraktový checkpoint doložil, že nynější `StorefrontOrderLineRequestSchema` neuchová délku a počet dílů: přímá sonda odstranila pole `cutLengthMm` a `pieceCount` jako neznámá. Rozšíření přepravního kontraktu ale samo neurčuje vlastnictví konfigurace, ceny a skladu. Následná revize na žádost uživatele proto stáhla předčasné doporučení umístit veškerou novou funkcionalitu do `demo.merchandise`; předchozí otázka A/B není schválením ani vynucenou volbou mezi dvěma jedinými cestami.

Upřesněný technický směr: navrhnout úzký průchod přesné konfigurace současným checkoutem při zachování nativních owner rozhodnutí. Katalog již nabízí `CatalogSelectionSchema` a validaci výběru; publikovaný `CurrentPricingDecisionApi` vrací skutečné cenové výsledky, zatímco dříve prozkoumaný `ExactPriceResolutionApi` kontroluje vstupy. Jejich existence neprokazuje hotovou nabídku řezání ani dostupnost souvislé tyče. D6 musí přesně zmapovat identifikátory vybraných SKU, konfigurační a cenové kontrakty, fyzické krytí a uložení snapshotu. Případná změna nynějšího objednávkového přenosu/snapshotu neznamená založení druhého kanonického modelu, ani automaticky přepis celého shopu. Důkazy a revize: `.codex/reports/akros-cut-length-research-20261201/DIRECTION-REVIEW.md` a starší `CONTRACT-CHECKPOINT.md`.

### Rozhodnutí před realizací

| ID  | Nutné rozhodnutí                      | Návrh / chybějící podklad                                                                                                                                                                                                                                                                                                                                                                |
| --- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Základ ceny materiálu a rozsah zbytku | Pracovní směr podle ověřeného AKROS nákupu a zadání uživatele: u způsobilých metrážových produktů součet objednaných délek + potvrzené řezy. V MVP bez zákaznické volby/řádku odřezku a bez nové administrace odřezků. Produkty vyžadující celé výrobní délky nezařazovat automaticky. Fyzické nakládání se zbytkem nebylo ověřeno; účtované metry samy neurčují skladový výdej (D2/D6). |
| D2  | Výrobní pravidla                      | Potvrdit prořez, toleranci, minimální délku, krok a jeho počátek, povolenou přesnost, začištění konců a rozdělení stejných dílů do více tyčí. Případ „2 × 3 m z 6 m“ je přijatelný jen při slučitelnosti s potvrzeným prořezem/tolerancí.                                                                                                                                                |
| D3  | Způsobilost a správa parametrů        | Konkrétní produkty/varianty, zdroj výrobní délky a nastavení, pravidla dědění a změn; ruční správa versus import/Symmy. Chybějící údaje nejsou výchozí délka 6 m nebo nulová cena řezu.                                                                                                                                                                                                  |
| D4  | Minimální odběr a balení              | Zachovat produktová pravidla AKROSu: ověřená trubka se objednává po metrech, podmínky ale obsahují i tyče prodávané pouze v celé 3m délce. Určit podporované SKU a vztah minima/násobků k celkovým objednaným metrům, počtu dílů nebo celým tyčím. Běžné `minimumQuantity=20` neznamená krok délky 20 mm. Konfigurátor nesmí pravidla obejít ani je aplikovat na nesprávnou veličinu.    |
| D5  | Cena, daň a množstevní úrovně         | Vlastník ceny řezání, měna, základ slevy a zaokrouhlení; daňová klasifikace služby a zobrazení položek. Použít existující Pricing/Tax rozhodnutí, ne natvrdo 21 % nebo automaticky stejnou sazbu jako materiál.                                                                                                                                                                          |
| D6  | Nativní hranice a fyzická dostupnost  | Potvrdit konkrétní publikované kontrakty Catalog → Pricing → Inventory → Order a kompatibilní napojení stávajícího `demo.merchandise`. Dostupné metry samy neprokazují dostupnost potřebné souvislé tyče. Pokud vybraný backend neumí potřebnou garanci, nákup zůstane nedostupný nebo se výslovně schválí užší rozsah.                                                                  |

### Vlastnictví a tok dat

- Catalog vlastní definici konfigurace a její revize; délka odpovídá existujícímu `MEASURED_VALUE` s explicitní jednotkou a přesným targetem Variant. Počet dílů je množství požadavku, nikoli další SKU nebo definice varianty. Použít publikované schema-only kontrakty a owner clients, nikoli importy privátní implementace Catalogu.
- Pricing vlastní cenu materiálu a služby; Tax její daňové posouzení. Výpočet používá přesné jednotky a peněžní hodnoty podle existujících kontraktů, nikoli závaznou JS floating-point kalkulaci v komponentě.
- Inventory a zvolená Reservation Authority vlastní fyzický skladový požadavek a jeho garanci. Oddělit objednané metry, spotřebované tyče, prořez a případný zbytek. Storefront nesmí vytvořit další evidenci autoritativního skladu.
- Objednávka uchová přesný výběr, délku, počet, jednotky, rozhodné revize, cenový a daňový výsledek a potvrzené výrobní údaje potřebné pro vyřízení. Poznámka zákazníka nenahrazuje typovaný kontrakt.
- Nynější demo endpointy jsou integrační body k posouzení, nikoli důkaz podpory uvedených nativních garancí. Chybějící veřejný kontrakt/generátor/gateway je blokující developer rozhodnutí; nelze jej obejít frontendovým mockem nebo přímým zápisem.

## Relevant Files

Use these files to implement the feature (cesty relativně k `app/`):

- `../docs/contexts/commerce/CONTEXT.md`, `../docs/contexts/inventory/CONTEXT.md` — přesný Catalog Selection, Product Configuration, vlastnictví skladu a Order Commitment.
- `docs/architecture/COMMERCE_APPLICATIONS.md`, `MICROVERTICALS.md`, `ACTIONS.md`, `ERRORS.md`, `MODULE_ENTRYPOINTS.md`, `DATA_ACCESS.md` ve stejné složce — veřejné owner hranice, generované klienty, Action a transakční služby.
- `docs/frontend/FRONTEND.md` — Effect klienti, stavy, i18n a UI kit.
- `packages/catalog-selection-contracts/src/domain/catalog-selection.ts` — veřejná schema-only hodnota přesného výběru; nepřidávat druhou identitu konfigurace.
- `packages/pricing-contracts/src/apis/current-pricing-decision.ts`, `packages/pricing-contracts/src/domain/pricing-decision.ts`, `verticals/pricing/shared/api.ts` — existující publikované peněžní rozhodnutí a zachování přesného Catalog Selection; není totéž co kontrola vstupů přes ExactPriceResolution. Konkrétní podporu řezání a dostupnost vstupní evidence doložit v D6.
- `verticals/catalog/shared/domain/configuration-definition.ts`, `product-configuration.ts`, `configuration-constraints.ts` ve stejné složce a `verticals/catalog/shared/apis/selection-evidence.ts` — existující definice, přesné hodnoty, validace a owner evidence; úpravy jen u vlastníka.
- `akros-storefront/src/features/cart/product-purchase-form.tsx` — spuštění dialogu u konkrétní varianty, zachování běžného nákupu.
- `akros-storefront/src/ontos/catalog-types.ts`, `catalog-projection.ts` ve stejné složce — pouze projekce potvrzených parametrů a jejich dostupnosti.
- `akros-storefront/src/features/cart/cart-state.ts`, `cart-storage.ts`, `cart-provider.tsx` ve stejné složce — identita řádku, persistování, revalidace a slučování.
- `akros-storefront/src/ontos/quote.ts`, `akros-storefront/src/app/api/ontos/orders/route.ts` — stávající přepočet a odeslání; hranice rozšířit přes generované typed Effect kontrakty, nepřidávat ad hoc fetch.
- `akros-storefront/src/features/checkout/cart-items-table.tsx`, `review-step.tsx`, `order-confirmation.tsx` ve stejné složce a `akros-storefront/src/ontos/reorder.ts` — souhrny, historie a opakování přesné konfigurace s novou validací.
- `akros-storefront/src/i18n/cs.ts`, `en.ts`, `sk.ts` ve stejné složce — texty, jednotky, validace a stavy.
- `verticals/merchandise/shared/actions/apply-command.ts`, `shared/domain/merchandise-model.ts`, `src/services/persistence.service.ts`, `src/services/merchandise-queries.ts` v tomto verticalu — dnešní demo objednávka, snapshoty a čtení; žádné přisvojení nativních Catalog/Pricing/Inventory faktů.
- `verticals/merchandise/scripts/akros-catalog.mts`, `akros-baseline.ts` ve stejné složce — adopce prodejních násobků a import; neplést balení s krokem řezu.
- `akros-storefront/tests/component/product-purchase-form.test.tsx`, `cart-items-table.test.tsx` ve stejné složce a `akros-storefront/tests/unit/ontos-quote.test.ts`, `ontos-order-route.test.ts`, `reorder.test.ts` ve stejné složce — rozšířit stávající testy toku.
- `verticals/merchandise/tests/unit/akros-storefront.test.ts`, `verticals/merchandise/tests/integration/storefront-catalog-postgres.test.ts` — regresní ochrana současného běžného nákupu.
- `verticals/catalog/tests/unit/product-configuration.test.ts`, `configuration-constraints.test.ts` ve stejné složce a `verticals/inventory/tests/unit/configuration-stock-item-binding.test.ts` — existující testovací místa pro přesnou konfiguraci a skladové vazby.

## Implementation Plan

### Phase 1: Foundation

Uzavřít D1–D6 s příklady a přiřadit kontrakty jejich vlastníkům. Ověřit existující veřejné operace a Codesmith podporu; schválit potřebná rozšíření. Začít generátorem, pokud vzniká nový podporovaný business artefakt. Definovat přesnou konfiguraci, jednotky, revize a kontrakt serverového výsledku.

### Phase 2: Core Implementation

Implementovat owner validaci délky, počtu, výrobního rozdělení, ceny a dostupnosti spolu s testy. Rozšířit přesnou identitu košíku a snapshot objednávky. Změna konfigurace nebo rozhodných pravidel vyžaduje nové posouzení; starý košík nemá nárok na původní cenu či podmínky.

### Phase 3: Integration

Zapojit schválený dialog přes existující UI-kit prvky a generované Effect klienty. Dokončit košík, checkout, revalidaci při odeslání, potvrzení a provozní výstupy. Ověřit souběh, idempotenci a regresi běžných prodejních násobků; teprve potom funkci aktivovat pro způsobilé produkty.

## Step by Step Tasks

IMPORTANT: Execute every step in order, top to bottom.

### 1. Uzavřít produktové a kontraktové předpoklady

- [ ] Zapsat rozhodnutí D1–D6, konkrétní podporované SKU a schválené numerické příklady. Netvrdit, že cizí e-shop představuje schválení pravidel AKROS.
- [x] Ověřit execution gate issue před realizací podle `../AGENTS.md`. Issue bylo při ověření otevřené a bez execution labelu. Podklady pro D2–D6 jsou rozpracované. Před nasazením řešení znovu ověřit stav issue a schválení rozsahu.
- [ ] Potvrdit mapu existujících veřejných operací, přesný výběr a jednotky mezi počtem dílů, mm, prodejními metry a fyzickým skladem. Případnou kompatibilní demo cestu vymezit bez druhého owner modelu.
- [ ] Prokázat jednu přesnou konfiguraci od košíku přes nativní validaci/cenu a fyzické krytí po objednávkový snapshot. Rozlišit nutné rozšíření současného přenosového kontraktu od nového vlastnictví business faktů; nevolit obecnou demo-only výjimku jen proto, že nynější schéma neznámá pole odmítá či zahazuje.

### 2. První implementační krok: Codesmith a veřejné hranice

- [ ] Před novým business artefaktem použít schválený generátor u příslušného vlastníka. `scaffold:action` i `scaffold:module-api` a jejich `--help` byly při plánování ověřeny; nejprve rozhodnout, zda stačí rozšíření existující operace. Tento plán nepředepisuje novou Action pro pouhý výpočet nabídky.
- [ ] Pokud je nový read nutný, použít `scaffold:module-api` podle ověřeného `mise exec -- pnpm scaffold:module-api -- --help`. Před spuštěním doplnit konkrétního vlastníka, název a access carrier z rozhodnutí D6; zde žádný nový endpoint není vydáván za existující API.
- [ ] Případnou novou mutaci nastavení generovat přes `scaffold:action` s explicitním legal-entity scope a `protected` authorization; HTTP adapter přes odpovídající podporovaný generátor po ověření jeho help.
- [ ] Chybějící podporovaný typ artefaktu nebo gateway nejprve řešit jako developer rozhodnutí a rozšíření Codesmith s jeho testy. Ruční nový business endpoint není náhrada.

### 3. Definice konfigurace a správa nastavení

- [ ] Zapojit explicitní způsobilost, výrobní délku, krok/počátek, povolenou přesnost, toleranci a cenové reference. Validovat kombinace v serverovém schématu; neúplné nastavení funkci neaktivuje.
- [ ] Použít přesný Variant target, jednotku a revizi Product Configuration. Změna admin/import nastavení nesmí přepsat historické objednávky.
- [ ] Doplnit owner testy publikace, nepřípustných kombinací, chybějících údajů, revizí a importní precedence. Zachovat dosavadní data a chování produktů bez řezání.
- [ ] Rozlišit způsobilý metrážový produkt a produkt prodávaný pouze v celé výrobní délce. Pro druhý bez schváleného pravidla konfigurátor neaktivovat. Nezavádět nastavení přibalení zbytku ani registr odřezků jako vedlejší rozsah tohoto MVP.

### 4. Serverová nabídka a proveditelnost

- [ ] Validovat délku, její krok i počet dílů nezávisle; neposouvat neplatnou naměřenou délku potichu na jinou hodnotu.
- [ ] Implementovat schválený výpočet spotřeby tyčí/prořezu/zbytku a počtu řezů. Pro více tyčí použít potvrzené pravidlo; nepoužívat univerzálně `počet dílů − 1` ani `počet dílů`.
- [ ] Vyžádat autoritativní cenu materiálu, řezání, daň a dostupnost. Vrátit rozpis, jednotky a rozhodné evidence/revize; nikdy nedůvěřovat klientské ceně nebo klientskému počtu řezů.
- [ ] Vedle výpočtu doplnit příklady z tabulky po potvrzení D1/D2, hranice prořezu, více tyčí, cenové úrovně, zaokrouhlení a nemožnost vyrobit díl z pouhého součtu kratších zbytků.
- [ ] Očekávané chyby deklarovat v typed Effect/HttpApi kontraktu: validace, forbidden, konflikt změněných podmínek, nedostupný rozhodující owner; frontend nesmí zaměnit výpadek za nulovou cenu nebo dostupnost.

### 5. Košík a objednávka

- [ ] Identitu řádku rozšířit o význam přesné konfigurace: běžná tyč, 1m díl a 2m díl stejné varianty se nesloučí. Stejná konfigurace se může sloučit jen při nové společné cenové a výrobní validaci.
- [ ] Přenést konfiguraci a explicitní počet dílů přes storage, quote, checkout, historii a reorder; opravit selektory změny/odebrání řádku, ne pouze `isSameLine`.
- [ ] V provozním detailu objednávky zobrazit variantu, počet dílů, délku jednoho dílu v mm, součet účtovaných metrů a rozpis materiálu/řezání. Nezaměnit `2 ks × 1 000 mm` s pouhým řádkem množství 2 m, z něhož počet fyzických dílů nelze odvodit.
- [ ] Přepočítat nabídku při změně počtu, obnově košíku a před potvrzením objednávky. Změněná cena či pravidla vyžadují viditelné nové potvrzení.
- [ ] Dokončení objednávky musí znovu nezávisle ověřit přesný výběr a owner evidence přes jejich současné governed hranice. Zápis, audit a owner-local skladové účinky musí dodržet transakční/idempotentní protokol; žádná společná DB transakce více vlastníků.
- [ ] Přidat testy odlišných délek, společné spotřeby více řádků, podvržené konfigurace/ceny, konkurence o poslední tyč, opakovaného odeslání a změny pravidel mezi quote a odesláním. Ověřit obnovu staršího košíku.

### 6. Konfigurátor a navazující obrazovky

- [ ] Složit UI z instalovaných `@techsio/ui-kit` Dialog, Slider, NumericInput/FormNumericInput, Button, Badge/StatusText a Link podle jejich skutečného API. Nevytvářet vlastní primitiva ani CSS. Pokud je nutná nová komponentová definice, nejprve projednat strategii podle `docs/frontend/FRONTEND.md`.
- [ ] Dodržet přijatou hierarchii a paletu: bílý dialog, šedý formulář/parametry, široké pravítko, délka a počet pod ním, cena a CTA vpravo dole; rozměry/barvy/typografie jen přes kit tokeny a Tailwind utility.
- [ ] Slider a číselná délka jsou synchronizované; počet je celé kladné číslo. Změna hodnot zneplatní starou nabídku a zruší/odfiltruje opožděnou odpověď. Dokud nová nabídka není potvrzená, CTA nepovolí starou cenu.
- [ ] Obsloužit načítání, neúplné nastavení, chybný vstup, nedostupnost, nedostatečný sklad, forbidden, změnu ceny/pravidel a opakování neúspěšného čtení; texty v CS/SK/EN a lokalizované jednotky/ceny.
- [ ] Ověřit mobil bez vodorovného přetékání, zkrácení popisků pravítka bez změny kroku, klávesnici, focus trap a návrat fokusu, Escape a vazbu chyby na konkrétní vstup. Kontakt a tolerance musí pocházet z potvrzených údajů AKROS.
- [ ] Doplnit komponentové testy každého interaktivního stavu; ověřit přesnou konfiguraci v košíku, rekapitulaci i výstupu pro obsluhu.

### 7. Validace a předání

- [ ] Spustit všechny níže uvedené validační příkazy postupně. Přidat konkrétní nové owner testy do seznamu až podle schválené mapy kontraktů; nezaměnit demo regresní testy za pokrytí nových nativních kontraktů.
- [ ] Na lokálním runtime ověřit nákup a bezpečný testovací zápis objednávky, změnu pravidel/ceny, reload, dva různé řezy stejné varianty a idempotentní opakování. Bez potvrzených výrobních a skladových pravidel funkci neaktivovat.
- [ ] Před aktivací zkontrolovat celý diff včetně předchozího WIP a zaznamenat zbývající omezení. Neobcházet hooky.

## Testing Strategy

### Unit Tests

Přesná délka/jednotka/krok/počet, katalogová konfigurace a revize, potvrzená cenová pravidla, počet řezů, zaokrouhlení, identita řádku, serializace a reorder. Komponentově synchronizace slideru, ruční vstup, zablokované CTA, ignorování zastaralé odpovědi, dostupná chybová hlášení a focus.

Regrese běžného množství: při explicitním režimu `MINIMUM_MULTIPLE` a minimu 20 jsou 20/40/60 platné; 35 neprojde formulářem, serverovým quote ani objednávkovým vlastníkem. Fyzické balení 200 se tím nepřepíše na 20. Toto pravidlo je nezávislé na kroku dělení v mm.

### Integration Tests

Veřejné kontrakty skutečných vlastníků, trusted tenant/market context, oprávnění a typed chyby, persistence přesné konfigurace, atomické owner zápisy a audit, souběžná spotřeba, retry/idempotence a změna revizí. Prohlížečový průchod desktop/mobil v testovacím runtime včetně skutečného uložení testovací objednávky, nikoli pouze frontendový mock.

### Edge Cases

- Nula, záporné/NaN číslo, desetinný počet kusů, délka nad výrobní délku nebo mimo krok, překročení podporované přesnosti a objemu.
- Celá tyč bez řezu; přesné zaplnění a kombinace, která po započtení prořezu již nevychází.
- Více tyčí, změna počtu ovlivňující řezy/cenu; souhrn více řádků stejné varianty.
- Metrážový produkt versus varianta s povinnou celou výrobní délkou; bez automatického přičtení neobjednaných metrů nebo odřezku. Zbytek nevytvoří skladovou dostupnost bez potvrzené owner evidence.
- Dostatek metrů při chybějící vhodné souvislé tyči; výpadek autoritativního skladu/ceny/daně.
- Stejná varianta s odlišnou konfigurací, starý košík, změna varianty při otevřeném dialogu.
- Změna pravidel/ceny mezi nabídkou a odesláním, dvojklik, retry po nejasném výsledku zápisu.

## Acceptance Criteria

- [ ] D1–D6 mají potvrzené odpovědi a realizace jejich rozsah nepřekračuje.
- [ ] Pouze způsobilý přesný výběr nabídne dialog s potvrzenými parametry a přijatou hierarchií UI.
- [ ] Délka i počet jsou ověřené samostatně; neplatný vstup neumožní objednávku ani přímým API požadavkem.
- [ ] Zákazník před přidáním vidí cenu materiálu, počet a cenu řezů, celkem bez/s DPH a schválenou toleranci. U způsobilého metrážového produktu platí součet objednaných délek; odřezek se nepřidává jako zákaznická volba či další položka a jeho předání není slibované.
- [ ] Cena, počet řezů a dostupnost jsou autoritativní serverová rozhodnutí včetně víceřádkové spotřeby; nepotvrzený stav blokuje nákup.
- [ ] Košík neslučuje různé konfigurace; objednávka a provozní výstupy zachovají přesné zadání a rozhodné snapshoty.
- [ ] Změna pravidel/ceny nebo souběžného skladu nezpůsobí přijetí neplatné objednávky; retry nevytvoří druhou objednávku ani druhý výdej.
- [ ] Běžné minimální odběry, prodejní násobky a balení zůstanou funkční.
- [ ] UI používá skutečné komponenty/tokeny knihovny, lokalizaci a funguje s klávesnicí i na mobilu.
- [ ] Cílené testy, integrační důkazy a úplná repo validace prošly; prototyp není vydáván za hotovou funkci.

## Validation Commands

Z `app/`, postupně; nejde o příkazy již provedené pro budoucí funkci:

- `mise exec -- pnpm --filter akros-storefront exec vitest run tests/unit/ontos-purchase-constraints.test.ts tests/unit/ontos-quote.test.ts tests/unit/ontos-order-route.test.ts tests/unit/reorder.test.ts tests/component/product-purchase-form.test.tsx tests/component/cart-items-table.test.tsx` — rozšířené testy nákupního toku.
- `mise exec -- pnpm --filter @app/merchandise exec rstest --project unit tests/unit/akros-admin.test.ts tests/unit/akros-storefront.test.ts tests/unit/akros-baseline.test.ts tests/unit/eshop-commands.test.ts --pool.maxWorkers 1` — regrese owner validace a importu.
- `mise exec -- pnpm --filter @app/catalog exec rstest --project unit tests/unit/product-configuration.test.ts tests/unit/configuration-constraints.test.ts --pool.maxWorkers 1` — existující katalogová validace; doplnit testy změněných publikovaných operací.
- `mise exec -- pnpm --filter @app/merchandise exec rstest --project integration tests/integration/storefront-catalog-postgres.test.ts --pool.maxWorkers 1` — existující persistence/read regrese v řádně připraveném integračním prostředí; sama neprokazuje podporu řezání.
- `mise exec -- pnpm check --concurrency 2` — úplná repo brána `pnpm check`; README tuto variantu předepisuje stroji s méně než 32 GB RAM. Předem uvolnit nepotřebné vlastní runtime procesy; nespouštět paralelně s dalšími buildy.

## Review Checklist

- [ ] Every acceptance criterion is satisfied.
- [ ] The diff complies with `../AGENTS.md`, `AGENTS.md`, and all relevant referenced guidance.
- [ ] MicroVertical, Action, generated BFF client, and typed Effect error boundaries are preserved.
- [ ] Tests cover every changed behavior and important failure path.
- [ ] No unrelated changes, dead code, or accidental API expansion remain.

## Notes

- Původní issue požaduje konfigurátor, nikoli celou novou implementaci Commerce. Chybějící podkladovou schopnost eskalovat konkrétně přes D6; nerozšiřovat úkol potichu na přepis architektury.
- Dnešní `demo.merchandise` nákupní tok a nativní cílové Commerce kontrakty jsou odlišné povrchy. Tento plán jejich shodu nepředpokládá a nepovoluje frontendový nebo demo-only obchvat owner garancí.
- Prodejní režim `MINIMUM_MULTIPLE` již existuje v rozpracovaných změnách a skutečný AKROS import jej explicitně nastavuje. Historické produkty bez tohoto režimu zachovávají legacy chování; samotné číslo v `minimumQuantity` globálně nemění starší kontrakt.
- Audit množství 2026-11-30: prošlo 107 stávajících frontend/BFF testů, 7 dočasných kontrol přesného případu minimum/krok 20 a 60 owner testů včetně přímého případu 20/40/60 versus 35. Formulář ponechá napsané 35 jako neplatný návrh a zakáže nákup; v košíku se 35 při blur opraví na 40 s oznámením. Podvržený klientský krok 1 serverové quote nepřesvědčí; owner objednávky 35 odmítne bez zápisu objednávky nebo skladového pohybu. Testy byly spouštěny postupně s jedním workerem. Nejde o úplnou repo bránu ani o nové ověření skutečné objednávky v živém runtime.
- Návrh v Dessn je vizuální prototyp s omezeným mockem. Kreditový nástroj `dessn_design_send` se nesmí použít; případné další návrhové změny toto omezení musí zachovat.

## Implementation Evidence

### Příprava 2026-12-01

- Výchozí testy proběhly před úpravami aplikačního kódu.
- Konkrétní mapa existujících veřejných kontraktů a zbývajícího integračního rozsahu: `.codex/reports/akros-cut-length-research-20261201/resume-20261201/IMPLEMENTATION-CHECKPOINT.md`.
- Na čistém závislostním commitu `21e3713ee86ab08b118b5bb2ce9bfb2954578515` prošlo 12 Catalog a 6 Inventory unit testů, bez přeskočených testů. Přímá read-only sonda provedla dalších 10 ověření přesného výběru, měřené délky a dnešní ztráty řezného zadání v demo requestu.
- Canonical Catalog Selection, měřená omezení a existence zveřejněného Pricing API nevyžadují druhý konfigurační model. Stále nedokládají živé cenové podklady pro řezání ani souvislou skladovou tyč.
- Čerstvý `origin/main` je `27332435f03995b94994745695d42dc456daf8fa`. Zkoumané hlavní hodnotové kontrakty jsou shodné, ale request purpose Catalog evidence a decimal regex Pricingu mají rozdíly vypsané v checkpointu; nelze slepě ztotožnit demo a main.
- Povinná příprava `mise exec -- pnpm sandbox:new -- akros-cut-to-length-16 --no-ai` skončila před vytvořením sandboxu s `The working-copy workflow differs from the committed main version.` Pravidlo `ontos-implement-spec` nepovoluje automatický fallback mimo Locki. Výjimka ani oprava sandbox workflow nebyly tímto checkpointem schváleny.
- Produkční zdroje, databáze, GitHub issue a ostatní WIP nebyly změněny. Cílené ověření není implementační ani runtime PASS celé funkce #16.
- Uživatel potvrdil `demo/sales-crm` jako cíl všech změn AKROS. Pro pilot vznikl oddělený worktree ze závislostního commitu `21e3713ee86ab08b118b5bb2ce9bfb2954578515`.
- Uživatel schválil práci přímo na notebooku bez Locki runtime, virtuálky a QEMU. Závislosti jsou nainstalované v odděleném checkoutu a cílem zůstává `demo/sales-crm`. Stejné výchozí testy zde prošly postupně s jedním workerem (12 Catalog, 6 Inventory).

### Rozpracovaná implementace

- `akros-storefront/src/features/cart/product-purchase-form.tsx` komponuje dialog z UI kitu. Dostupnost ovládání vyžaduje výslovně předané nastavení pro zvolenou metrážovou variantu. Pohyb pravítkem aktualizuje délku, ruční hodnota mimo krok se zobrazí jako chyba a počet dílů vyžaduje kladné celé číslo. Nastavení hodnot v komponentovém testu je fixture. Katalog zatím nastavení na zákaznickou stránku nepředává a nabídka není zapojená.
- `akros-storefront/src/ontos/quote.ts` odmítá řezné zadání ve stávajícím protokolu běžné objednávky. Původní stav v testu reálné HTTP route odpověděl 200 a odeslal 5 m bez údaje o 2 dílech po 2,5 m. Po opravě stejný požadavek vrací 400 bez volání zapisovací Action. Owner HTTP API má samostatně zapnuté odmítání nadbytečných polí. Původní sonda ztráty polí dekódovala schéma přímo, bez tohoto HTTP nastavení.
- Ukázková varianta `3trks021000006010` má v importovaných katalogových datech minimum 1 m, balení 6 m a 12 m celkové zásoby. Tato kombinace dovoluje například dva celé kusy po 6 m i tři kusy po 4 m. Zdrojový kontrakt Symmy nese souhrnný údaj o množství ve skladu. Bez dalšího údaje nelze zaručit jediný 5m díl.
- Nativní Inventory dnes váže přesný výběr na skladovou položku se stejným významem a jednotkou. Prodej nařezaného dílu potřebuje doložený převod poptávky na spotřebu celých tyčí u vlastníka výroby/skladu. Přímá záměna řezaného výběru za variantu celé tyče by přesný výběr porušila. V tomto kroku ještě nebyl dohledaný veřejný ceník AKROS. Novější zjištění jsou v části Ceník AKROS a první reálná varianta.
- [AKROS – Hutní materiál](https://www.akros.cz/hutni-material) veřejně potvrzuje dělení na přání. Cenu, toleranci a skladovou evidenci celých tyčí z této stránky nelze doložit.

Pro první skutečnou nabídku potřebujeme na jednom konkrétním SKU ověřit, jaký zdroj vydá a rezervuje počet souvislých tyčí v deklarované délce. Z něj musí jít ověřit i negativní případ: 12 m rozdělených na kratší kusy nesmí potvrdit 5m díl. Ceník AKROS musí určit částku za řez, pravidlo počtu účtovaných řezů a daňové zařazení služby. Pokud například dva objednané díly po 1 m vyžadují podle potvrzených pravidel dva řezy, zákazník uvidí cenu 2 m materiálu a dvou řezů. Sklad se přitom posuzuje podle skutečné potřeby výrobní tyče. V objednávce zůstane `2 × 1 000 mm` a rozpis ceny.

Lokálně prošel `NODE_OPTIONS=--max-old-space-size=2048 RAYON_NUM_THREADS=1 NEXT_TELEMETRY_DISABLED=1 mise exec -- pnpm --filter akros-storefront check`. Výsledek zahrnuje formát, lint, typovou kontrolu, 1 090 testů (112 souborů) a Next produkční build. Vitest běžel s jedním workerem podle konfigurace balíku. Lint a Next vypsaly dosavadní upozornění. Bez autoritativního ceníku a fyzické skladové evidence se netestovalo vložení řezu do skutečného košíku ani objednávka řezání.

### Košík na aktualizované větvi 2026-12-02

- Lokální větev obsahuje `demo/sales-crm` na `57c459da3` a oba commity předchozích oprav běžného nákupu.
- Košík rozlišuje běžnou metráž a návrh řezu podle produktu, varianty, délky a počtu dílů. `2 × 1 000 mm` a `1 × 2 000 mm` zůstanou oddělené i po obnovení, a každý lze samostatně odstranit a vrátit. Neplatný uložený řez se neobnoví jako běžná metráž.
- Řez v rozpracovaném košíku je záměr zákazníka. Do připojení serverové nabídky nemá potvrzenou cenu, nelze ho měnit přes běžný editor metrů a pokladna ho neodešle. Nové testy ověřují i přímý pokus o odeslání s původním protokolem, který dříve řez zahodil.
- Skutečná sazba řezu je vstup pro zpřístupnění reálného produktu. Nabídku lze předtím ověřovat s výslovným testovacím ceníkem. Nativní kontrakt `CartDraftAddEntrySchema` už umí přenést `CatalogSelection` a množství s vlastní jednotkou. Současný skladový binding vyžaduje stejný přesný výběr, takže pro ověření výroby z tyče potřebuje doložený výpočet a rezervaci spotřeby suroviny. Zákaznický návrh řezu se nestává skladovým důkazem.
- `mise exec -- pnpm --filter akros-storefront check` prošel na aktualizované větvi s `NODE_OPTIONS=--max-old-space-size=2048` a `RAYON_NUM_THREADS=1`. Zahrnuje formát, lint, typy, 1 110 testů ve 113 souborech a produkční build. Prohlížečový průchod skutečnou objednávkou řezu zůstává otevřený.

### Ověření serverového výpočtu na testovací variantě

- Spustitelná sonda: `mise exec -- node --test .codex/reports/akros16-server-proof/cut-to-length.test.mjs` z `app/`. Sedm scénářů prošlo. Používá skutečnou validaci měřené konfigurace z Catalogu, schéma nativního návrhu košíku a kalkulaci daňových částek z Merchandise. Nastavení řezu, sazby a sklad jsou testovací a potvrzení objednávky probíhá v paměti.
- Nastavení sondy má 6m tyč, řez se ztrátou 3 mm a testovací sazby 100 Kč/m a 10 Kč/řez bez DPH. Pro `2 × 1 000 mm` vyjde 200 Kč za materiál, 20 Kč za dva řezy, 266,20 Kč včetně testovací DPH a jedna potřebná celá tyč. Tři 4m kusy neumožní objednat jeden 5m díl. Při prořezu 3 mm nelze z jedné přesné 6m tyče vyrobit dva přesné 3m díly. Tato čísla neurčují sazbu, prořez ani toleranci AKROS.
- Sonda uchová délku a počet při potvrzení a zopakování stejného požadavku, a zneplatní nabídku při změně rozhodující revize či při nedostupnosti tyče. Její evidence tyčí ani zápis objednávky nepoužívají databázi, ERP či skutečné rezervace.
- Dnešní `OrderLineSchema` Merchandise rozpis řezu ve striktním režimu odmítne a při dekódování neznámých polí jej zahodí. Native Inventory navíc nemůže použít skladovou vazbu nezkrácené varianty jako vazbu nařezaného výběru. Regrese `configuration-stock-item-binding.test.ts` ověřuje `MISSING_BINDING` při poptávce dvou 1m dílů, když existuje jen vazba na nezkrácenou variantu. Sedm testů Inventory a dvanáct testů Catalog prošlo.
- Nativní `final-cart-candidate.service.ts` pro objednávku ověřuje schválenou nákupní poptávku, jejího kupujícího a přesnou revizi košíku. `FinalCartCandidateMaterialSchema` vyžaduje zákaznický profil a konkrétního principála. AKROS dnes umí hosta v samostatném toku `PlaceStorefrontOrder`; samotná výměna cíle API proto nestačí.

Pro pilot v současném checkoutu je nejmenší změnou jeden samostatný testovací SKU s vlastním počtem celých tyčí. Tento testovací sklad nesdílí kusy se standardní metráží ani s nativním skladem. Při skutečném zápisu pilotu by stávající objednávkový vlastník v jedné transakci zaznamenal přesný rozpis a spotřebu testovací tyče, při opakovaném odeslání by vrátil původní objednávku. Objednávání reálné varianty by se tím nezapínalo. Tato cesta vyžaduje výslovné rozhodnutí, zda lze rozšířit dnešní demo checkout o takto oddělený pilot. Nativní cesta vyžaduje samostatně vyřešit odvození a rezervaci spotřeby suroviny a dokončení B2C objednávky bez schvalovacího procesu.

### Ověření současného objednávkového toku

- Sonda spustila skutečný přechod stavu `evolveMerchandiseState` na testovacích datech. Běžné 2 m z 6 m potvrdí nabídku za 242 Kč, při objednávce odepíše 2 m a ponechá 4 m. Opakování vrátí stejnou objednávku a storno vrátí 2 m. Nabídka nemění stav. Příkaz s přesným zadáním řezu striktní dekodér odmítne.
- Konfigurace `2 × 1 000 mm` se stejnou testovací sazbou za materiál potřebuje jednu celou tyč a má potvrdit 266,20 Kč včetně dvou řezů a testovací DPH. Rozdíl nejde vyjádřit pouhou změnou množství v běžném řádku. Potřebujeme samostatný výrobní podklad vedle účtovaných metrů. Před vrácením celé tyče po stornu musí sklad potvrdit, že zůstala vcelku.
- Stávající editor objednávky páruje řádky podle produktu a varianty. Pilot musí buď předat přesnou identitu řezu i do editace a přepočtu, nebo u nařezaného řádku editaci zpočátku zablokovat. Zapisovací operace musí znovu ověřit dostupnost pro všechny řádky objednávky dohromady.
- `NODE_OPTIONS=--max-old-space-size=2048 RAYON_NUM_THREADS=1 mise exec -- node --test .codex/reports/akros16-server-proof/cut-to-length.test.mjs` prošel v 8 scénářích. `NODE_OPTIONS=--max-old-space-size=2048 RAYON_NUM_THREADS=1 mise exec -- pnpm --filter @app/merchandise test:unit --pool.maxWorkers 1 tests/unit/akros-storefront.test.ts` prošel v 9 scénářích. Sonda mění pouze testovací stav v paměti. Nasazený checkout a perzistence řezu zatím nebyly ověřeny.

### Schválený pilot v lokálním checkoutu

- Pilot používá pouze testovací variantu `AKROS-CUT-PILOT-6M` v lokálním vývojovém prostředí AKROS s výslovným přepínačem `ONTOS_AKROS_CUT_PILOT=true` u Merchandise i storefrontu. Oddělená varianta eviduje pouze celé 6m tyče. Sazba placeného řezu je 30 Kč bez DPH. První řez zdarma na každé tyči je pracovní pravidlo pilotu. Minimální délka i krok 1 m vycházejí z pozorovaného běžného prodeje referenční trubky.
- Uživatel schválil kapacitu podle nominální délky. Přesné zaplnění tyče využije její konec jako poslední hranu. Objednání `2 × 2 000 mm` i `3 × 2 000 mm` proto z jedné 6m tyče vyžaduje dva řezy. Čtyři takové díly potřebují dvě tyče. Nulový prořez zapsaný v nové pilotní nabídce popisuje model kapacity, nikoli fyzickou toleranci výroby.
- Dialog po změně délky nebo počtu asynchronně požádá Merchandise o novou nabídku. Potvrzenou nabídku lze vložit do košíku. Při odeslání objednávky Merchandise znovu zkontroluje dostupnost a přijatou cenu, v jedné transakci uloží přesné rozměry a odečte spotřebované celé tyče. Cena materiálu odpovídá objednané délce. Zbytek tyče se zákazníkovi nenabízí a pilot ho nevrací do dostupného skladu.
- Starý košík s neoceněným řezem čeká na potvrzenou nabídku. Různé konfigurace se neslučují. Opakování stejného odeslání vrátí původní objednávku. Provozní detail čte rozměry ze zapsané objednávky, editaci řezaných řádků a zahájení expedice pilot omezuje.
- Při souběžném zápisu dvou testovacích objednávek v PostgreSQL uspěla jedna. Z databáze se načetlo `2 × 1 000 mm`, dva fyzické řezy, jeden placený řez, jedna tyč a 278,30 Kč včetně testovací DPH. Druhá nabídka již nedostala poslední tyč a opakování úspěšného požadavku vrátilo stejnou objednávku.
- Základ lokální větve `feat/akros-cut-to-length-16-local` je `origin/demo/sales-crm` na `8085f52fa`. Obsahuje obě opravy z PR #1823 a doplněnou migraci existujícího katalogu. Změny pilotu jsou ve stávajícím samostatném checkoutu.
- Před povolením u reálných SKU je potřeba potvrdit rozsah prvního řezu zdarma, daňové pravidlo služby, prořez a toleranci. Sklad a vyřízení objednávky musí pracovat s evidencí skutečných souvislých tyčí a jejich rezervací.
- Finální kontrola AKROS storefrontu prošla včetně formátu, lintu, typů, 1 113 testů a produkčního buildu. Cílené Merchandise testy prošly v 33 scénářích a sestavení referenčního grafu typů prošlo. Lokální test v PostgreSQL navíc ověřil, že po souběhu a opakování požadavku zůstane právě jeden výdej 6 m a nulový zůstatek.
- Lokální pilotní backend a jeho publikace proběhly. Vytvoření testovacího produktu přes běžnou Merchandise Action následně zastavila nedostupná aktuální sazba DPH. Samostatná akce obnovy sazeb ve vývojovém prostředí skončila `503 merchandise_reference_unavailable` i po návratu k původnímu Merchandise. Běžný lokální web běží opět proti původnímu backendu. Testovací profil pro ruční prohlížečový průchod nebyl založený a z prohlížeče pilotní objednávka odeslaná nebyla.
- Po obnovení původního backendu na portu 3070 se produkt načetl a pole běžného množství opravilo 35 na dostupné maximum 20. Kontrola košíku vrátila `PRICE_UNAVAILABLE`. Obnova DPH vrátila 503 i po restartu lokální služby Tax.

### Prohlížečový průchod pilotem v lokálním prostředí

- Příčinou výpadku ověřování ceny byl chybějící sestavený vstup API Daní v lokálním `dist`. Po obnovení sestavení prošla akce obnovy sazeb a běžný košík vrátil `canCheckout: true`. Stejné chybějící sestavení API zákaznických účtů blokovalo první pokus o odeslání. Po samostatné kontrole typů, sestavení a restartu bylo dostupné i toto API.
- Testovací profil `AKROS-CUT-PILOT-6M` běží na [lokálním AKROSu, port 3071](http://127.0.0.1:3071/cs/produkt/test-delene-profily-6-m). Host v prohlížeči zadal `2 × 1 000 mm`, viděl 220 Kč bez DPH a 266,20 Kč s DPH za řezané zboží a prošel dopravou, dodacími údaji a potvrzením. Pokladna vrátila `PLACED`, objednávka `OBJ-2026-0009` měla 385,20 Kč s dopravou.
- Přímé čtení lokálního PostgreSQL potvrdilo jediný uložený řádek s délkou 1 000 mm, dvěma díly, dvěma řezy a jednou spotřebovanou tyčí. Skladový deník obsahuje příjem 12 m a jeden výdej 6 m. Zbývající celá tyč je připravená pro ruční ověření.

### Ověření pilotu s ceníkem AKROS

- Základ větve `feat/akros-cut-to-length-16-local` odpovídá aktuálnímu `demo/sales-crm` na `164ac88e5d0b5ba7ee284681d9ebdc813848dc55` ověřenému na GitHubu 2. 12. 2026.
- Na portu 3071 prohlížeč odmítl délku 500 mm pod minimem a 1 500 mm mimo krok. První řez u jednoho 1m dílu stál 0 Kč. U `2 × 1 000 mm` zobrazil jeden placený řez a cenu zboží 230 Kč bez DPH / 278,30 Kč s DPH. Částka za materiál vychází z místní testovací ceny 100 Kč/m bez DPH.
- Pokladna uložila `OBJ-2026-0010` za 397,30 Kč včetně dopravy. Potvrzení zobrazilo stejné číslo a živý stav dorazil s HTTP 200. Administrace i PostgreSQL vrátily stejné rozměry, dva fyzické řezy, jeden placený řez a příplatek 30 Kč bez DPH. Ze skladu se jednou odečetla jedna 6m tyč a zůstatek klesl na nulu. Následně přibyla jedna místní testovací tyč a potvrzení dostupnosti znovu povolilo vložení řezu do košíku.
- Prošlo 1 113 testů storefrontu, formát, lint a samostatná kontrola typů. Sestavení klienta i Merchandise prošlo po oddělení typové kontroly, kterou notebook vykonal před sestavením. Prošel také PostgreSQL test souběhu a opakovaného odeslání.
- Po rozdělení serverové validace a opakovaného odeslání prošel lint všech dotčených souborů vlastníka, 10 cílených unit testů, PostgreSQL scénář a typová kontrola Merchandise. Celorepozitářový běh potvrdil API kontrakty i hranice služeb. Globální lint a typová kontrola skončily kvůli paměti notebooku a kontrola manifestů odmítla lokální sestavené ID Merchandise vůči zdrojovému ID.

### Předání lokálního pilotu

- Dialog podle Dessnu prošel v prohlížeči při šířkách 1 440, 922 a 390 px. Při jedné přesné 6m testovací tyči a prořezu 3 mm zadání `3 × 2 000 mm` nedostalo nabídku. Ze stejné tyče prošlo `2 × 2 000 mm`. Na už uložené objednávce `OBJ-2026-0010` prošlo opakované načtení živého potvrzení. Košík znovu serverově přepočítal `2 × 1 000 mm` na 278,30 Kč s DPH.
- Při opakování objednávky z účtu pilot přidá běžné položky. U řezu vyzve k novému zadání délky a počtu na detailu produktu. Tím zabrání převedení starého řezu na obyčejnou metráž. Regresní test před opravou selhal a následný společný běh sedmi souborů potvrdil 140 testů.
- Po této opravě prošly samostatně `mise exec -- pnpm --filter akros-storefront run format:check`, `lint`, `typecheck`, `test` (1 114 testů ve 113 souborech) i `build` včetně typové kontroly Next.js. Nové sestavení běží na portu 3071.
- Pro zavedení prvního skutečného SKU potvrdit u výroby nejmenší délku, krok, prořez a toleranci na konkrétním zadání `3 × 2 000 mm` z běžné 6m tyče. Doložit jednotku prvního bezplatného řezu a zdroj dat, ze kterého lze rezervovat souvislé tyče pro konkrétní variantu. Dokud tyto vstupy chybějí, server povoluje konfigurovaný řez jen na místním testovacím SKU.

### Ověření nominální kapacity v pilotu

- Na portu 3071 server potvrdil `2 × 2 000 mm` za 520,30 Kč s DPH a `3 × 2 000 mm` za 762,30 Kč s DPH. Každá nabídka zahrnovala jednu tyč, dva fyzické řezy a jeden placený řez za 30 Kč bez DPH. Čtvrtý díl při jedné tyči skladem zablokoval tlačítko nákupu. Košík po načtení stále zobrazil `3 × 2 000 mm` a 762,30 Kč s DPH. Znovu se načetlo i potvrzení starší testovací objednávky `OBJ-2026-0010`.
- Prošlo 10 unit testů Merchandise, 92 cílených testů storefrontu, typové kontroly obou balíků a PostgreSQL test souběhu. Ve skutečné databázové transakci se ze dvou souběžných pokusů o poslední tyč zapsala jediná objednávka na tři 2m díly s jediným odpisem 6 m.

### Podmínky prvního vydání do `demo/sales-crm`

- Kontrola 2026-12-02 potvrdila, že výchozí commit pracovní větve je aktuální GitHub `demo/sales-crm` (`164ac88e5`). Workflow **Zerops Stage Deploy** má na GitHubu stav `disabled_manually`. Připravenost PR a povolení doručení do cílového prostředí se posuzují samostatně.
- Dosavadní výpočet a prohlížečový průchod dávají očekávaný příklad pro první reálnou variantu. Dva nebo tři nominální 2m díly z 6m tyče vyžadují dva fyzické řezy. Výrobní pravidlo, cena služby a daň se publikují pro konkrétní způsobilou variantu. Pilotní tarif počítá první řez zdarma za každou tyč. To, na co se sleva vztahuje u reálných objednávek, musí potvrdit AKROS.
- Stávající kontrakt Symmy posílá absolutní množství jednoho ERP itemu v jednom skladu. Z množství v metrech nelze odvodit délky, které lze rezervovat. Například dvě 3m tyče nedají tři 2m díly, i když mají dohromady 6 m. Obyčejná vazba surové varianty v Inventory se navíc nepoužije pro přesný nařezaný výběr. Regrese vrací `MISSING_BINDING`. První vydání potřebuje pro zvolené SKU doloženou pozici celých tyčí, nebo skladové členění podle souvislých délek, a rezervaci spotřeby v jeho existujícím skladu.
- Zadání délky a počtu musí projít do vydatelného provozního detailu objednávky. Pilotní objednávka má záměrně omezené přechody stavu a výstup pro expedici je součástí produkčního napojení. Pouhé rozšíření přepínače prostředí by tuto část nepřipravilo.
- Storefront a Merchandise u testovací varianty vyžadují shodně vývojové prostředí, právnickou osobu AKROS a výslovný přepínač pilotu. Zapnutí reálné varianty má následovat až po prokázání nabídky, rezervace a vyřízení přes veřejné kontrakty vlastníků a po průchodu kontrolami na přesném commitu určeném k vydání.
- Podmínky zapnutí prošly 100 cílenými testy storefrontu. Prošlo všech sedm testů skladové vazby, sestavení storefrontu a opakovaný průchod živým pilotem na portu 3071 včetně košíku s `3 × 2 000 mm`.

### První vydání pro skutečnou variantu v AKROS Sales

- Podporovaná varianta je svařovaná trubka `3trks021000006010` po metrech. Konfigurátor používá nominální výrobní délku 6 000 mm, minimum a krok 1 000 mm. Jedno zadání z jedné tyče na objednávku je rozsah ověřený pro první vydání. Dvě objednávky na odlišné délky lze zadat samostatně.
- [Ceník AKROS](https://www.akros.cz/cenik-rezani) pro tuto kategorii stanoví první řez zdarma a 30 Kč bez DPH za další řez. Pro `3 × 2 000 mm` vycházejí dva fyzické řezy, jeden placený. Cena materiálu se určuje ze skutečného Merchandisového ceníku dané varianty. DPH se u řezaného řádku počítá z nezaokrouhleného jednotkového základu převedeného na celou objednanou metráž.
- V **Produkty → skladové pohyby** skladník vybere variantu a **Potvrzení celých tyčí pro dělení**. Zapíše počet souvislých 6m kusů fyzicky vyhrazených pro objednávky řezání a poznámku, kde je ověřil. Počet musí odpovídat dostupným, dosud nepřislíbeným tyčím. Potvrzení nemění součet metrů a neposílá do Symmy skladový pohyb s nulovým množstvím. Nula výslovně uzavře prodej řezání.
- Zapsaná objednávka atomicky odečte jednu celou tyč i příslušných 6 m ze stávajícího skladu. Běžný skladový pohyb nebo nový souhrnný stav ze Symmy potvrzení této varianty zneplatní. Skladník znovu spočítá vyhrazené tyče. Při stornu potvrzené objednávky se materiál vrátí do prodejního skladu pouze po fyzické kontrole a samostatném skladovém příjmu.
- Aplikace AKROS i Merchandise vyžadují při zapnutí `ONTOS_AKROS_CUT_TO_LENGTH=true`. Prodej využívá stávající objednávkový a skladový deník AKROS Sales a při chybějícím potvrzení fyzického skladu odmítne konfiguraci. Připojení nativních modulů Catalog, Pricing a Inventory k checkoutu Sales zůstává samostatnou migrací. Nový katalogový rozměr se z veřejného součtu metrů neodvozuje.
