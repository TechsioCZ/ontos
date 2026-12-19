# Czech morphology lexicon: data provenance

## What is included

No third-party data is included in a shipped data module. `cs-data-v1.ts` still ships alone and
reports coverage `seed`; the seed text is described below.

The offline converter `scripts/convert-cs-lexicon-sources.mts` and the fixture-built test files
exist, and `scripts/build-cs-morphology.mts` accepts a licence notice for the data-module header.
The real import waits on the licence gate below; no Wiktionary dump has been downloaded and no
`cs-data-v2.ts` has been built.

The files in `tests/fixtures/cs-lexicon/` (`wiktionary.xml`, `source.tsv`, `supplement.tsv`) and
`MAJKA_FIXTURE_ENTRIES` in `tests/support/cs-lexicon-fixture.ts` are hand-written test data
authored in this repository, not taken from Majka or Wiktionary. The first line of `source.tsv`
and `supplement.tsv` is the header the converter writes for any input and does not mean that
Majka or Wiktionary data is in the repository.

`cs-data-v1.ts` is generated from the seed lexicon authored in this repository for TechsioCZ/ontos
#1599. The reviewed seed text is `CS_SEED_SOURCE` in `scripts/build-cs-morphology.mts`. It holds
nine lexemes with their full paradigms: `židle`, `stěna`, `stůl`, `polštář`, `držák`, `televizor`,
`dřevo` (nouns) and `dětský`, `dřevěný` (adjectives). The forms were written by hand from standard
Czech declension and were not copied from a dictionary, corpus, model or website.

The data reports coverage `seed`. It proves the mechanism and the mandatory fixtures of #1639 and
#1706. It is not Czech vocabulary coverage: any word outside these nine lexemes is an unknown form
and gets no morphology match. Acceptance rows that need vocabulary coverage are not PASS on this
data.

## What a lexeme is

One lemma, one part of speech, and the inflected forms listed for it. The lexicon contains no
suffix rules, no derivations (`dřevo` and `dřevěný` are separate lexemes) and no negated forms.

Negated forms never enter the lexicon. A source may list them in a separate fourth column; the
build checks them for conflicts and leaves them out. In the forms column, a lemma whose folded
spelling does not start with `ne` drops all folded forms that start with `ne` (for example `není`
under `být` or `nehnal` under `hnát`). For lemmas that start with `ne`, the build only drops a form
when removing `ne` gives another form listed in that row (`nenesl` next to `nesl` under `nést`).
The source conversion must put any remaining negated forms in the fourth column and the review
must confirm them.

The lemma is always a form of its lexeme, also when the forms column leaves the headword out.
Forms shorter than three code points are not stored; a lexeme left with no form is skipped.

Rows with the same lemma and part of speech within one source are homonyms and get their own
identity (`kolej:noun:1`, `kolej:noun:2`), also when their paradigms are identical.

## Adding a larger lexicon

The product owner and legal approved option A (#1766): the Majka Czech Limited 2.0 automaton as
the main source plus a Czech Wiktionary inflection-table supplement.

| Source                          | Licence                                        | Position                                |
| ------------------------------- | ---------------------------------------------- | --------------------------------------- |
| Majka Czech Limited 2.0         | CC BY-SA 4.0                                   | Approved.                               |
| Majka Czech Free                | CC BY-NC-SA 4.0                                | Rejected: non-commercial.               |
| Wiktionary inflection tables    | CC BY-SA 4.0                                   | Approved as supplement.                 |
| MorfFlex CZ 2.1                 | CC BY-NC-SA 4.0; commercial licence on request | Not pursued (option B, kept for later). |
| MorphoDiTa, UDPipe Czech models | CC BY-NC-SA                                    | Rejected: non-commercial.               |
| Hunspell `cs_CZ`                | GPL-2.0                                        | Not pursued.                            |

Required attribution texts:

- Majka Czech Limited 2.0, Natural Language Processing Centre, Faculty of Informatics, Masaryk
  University, Brno (https://nlp.fi.muni.cz/ma/), CC BY-SA 4.0. Cite: Pavel Šmerk, Fast
  Morphological Analysis of Czech, RASLAN 2009.
- Czech Wiktionary contributors (https://cs.wiktionary.org), dump cswiktionary-20261201, CC BY-SA 4.0.

The derived data file is CC BY-SA 4.0 and share-alike applies to that file. The notice is written
into the data module header by `build-cs-morphology.mts --notice <file>`.

Conversion rules:

- Majka nouns (`k1`), adjectives (`k2`) and verbs (`k5`) only; eN forms go to column 4;
- root `!` and `^` compound parts are dropped;
- lemmas or forms that are not all lowercase are dropped;
- seed lemma and part-of-speech pairs are dropped from both sources;
- Wiktionary contributes only Substantivum (cs) and Adjektivum (cs) tables in the čeština section,
  and only for lemmas Majka lacks.

Licence gate: the downloaded `majka-com.w-lt` (SHA-256
`a876aa313e351c2fa2c842361fbb27755d4e6f8d5d3443bbe4152670e98bb344`, 1,065,180 bytes) contains no
licence text; CC BY-SA 4.0 is stated only on https://nlp.fi.muni.cz/ma/. The import waits for the
owner to confirm that the page counts as the licence. The Majka reader is checked only against the
fixture encoder; on the first real run, compare the printed Majka entry count with the page's
3,393,080 triplets.

## How data is produced

`scripts/build-cs-morphology.mts` converts tab-separated text into a data module. It downloads
nothing. Input: one lexeme per line: lemma, part of speech (`adjective`, `noun`, `verb`), forms
separated by spaces or commas, and optionally a fourth column with the negated forms.

Regenerate the seed module:

```
node scripts/build-cs-morphology.mts --source-date 2026-12-04 --coverage seed \
  --out src/search/lexical/morphology/cs-data-v1.ts
```

Build a larger lexicon from a caller-supplied, signed-off source:

```
node scripts/build-cs-morphology.mts --source <lexicon.tsv> --source-date <YYYY-MM-DD> \
  --coverage full --out src/search/lexical/morphology/cs-data-v<slot>.ts --slot <slot> \
  [--supplement <supplement.tsv>] [--without-seed] [--notice <file>]
```

`--coverage full` is refused unless `--source` names a lexicon that contributes lexemes of its own:
the seed, alone or with a supplement, is always coverage `seed`. A defect in a row is reported with
its line and the source it belongs to (the built-in seed or the file path).

The seed rows are included by default. A lemma and part of speech pair repeated across the seed,
source, or supplement is rejected with the later row’s file and line. Remove the overlapping row
from the reviewed TSV, or merge the seed vocabulary into the reviewed source and use
`--without-seed`. The script
writes unformatted TypeScript; run the repository formatter on the output. A unit test checks that
`cs-data-v1.ts` is exactly what the script makes from the seed text.

The data module holds the lookup as it is served: the lexeme identities, the folded forms sorted
and front-coded, and the lexeme ids of each form. Nothing is folded, parsed or sorted at start.
The current version is read when the service starts; a superseded version is read only when a
profile with its identity is first resolved.

The conversion fails, and writes nothing, when the sources hold no lexeme, when more than 32
lexemes share one folded form, or when a lexeme identity is longer than 300 characters. The loader
applies the same checks, so data that the build accepts is data that loads.

## Size and memory limits

A data version must stay within `CS_LEXICON_LIMITS` in `cs-lexicon.ts`. The loader checks them
from the counts alone, before it hashes or decodes anything, and the build reads its result back
with the loader, so a source over a limit is refused with the limit it breaks and nothing is
written. A lexicon is never cut down to fit.

| Limit             | Value            | Refusal code       |
| ----------------- | ---------------- | ------------------ |
| Lexemes           | 1,000,000        | `lexeme-limit`     |
| Data module text  | 32 Mi code units | `data-size-limit`  |
| Folded forms      | 2,000,000        | `form-limit`       |
| Form-lexeme pairs | 4,000,000        | `lexeme-id-limit`  |
| Decoded lookup    | 64 MiB           | `index-size-limit` |
| Lexemes per form  | 32               | `homonym-limit`    |
| Lexeme identity   | 300 characters   | `lexeme-id`        |

Memory of one loaded data version is its module text plus the decoded lookup. The lookup is four
typed arrays and nothing per form: two bytes per code unit of the folded forms, eight bytes per
form and four bytes per form-lexeme pair. Its size is measured on those arrays and reported as
`coverage.indexBytes`; the seed takes 1,956 bytes. A process holds the current version and every
superseded version that an active generation still resolves. Data that breaks a limit loads as
unavailable with reason `cs-lexicon-<code>`, never as matching without morphology.

## Dropping in a licensed dictionary

Once the source is signed off (see above):

1. Run the converter on the downloaded Majka automaton and Czech Wiktionary dump:

Run from app/packages/core-runtime. Stop if either licence check prints 0.

```
D=$(mktemp -d /tmp/d26-dict-src.XXXXXX)
curl -fL --proto '=https' -o "$D/majka-com.w-lt" https://nlp.fi.muni.cz/ma/majka-com.w-lt
shasum -a 256 "$D/majka-com.w-lt"; ls -l "$D/majka-com.w-lt"
LC_ALL=C grep -a -c -E 'by-sa/4\.0|Attribution-ShareAlike 4\.0' "$D/majka-com.w-lt"
curl -fL --proto '=https' -o "$D/cswiktionary-20261201-pages-articles.xml.bz2" https://dumps.wikimedia.org/cswiktionary/20261201/cswiktionary-20261201-pages-articles.xml.bz2
bunzip2 -k "$D"/*.bz2
grep -c 'creativecommons.org/licenses/by-sa/4.0' "$D/cswiktionary-20261201-pages-articles.xml"
node scripts/convert-cs-lexicon-sources.mts --majka "$D/majka-com.w-lt" --wiktionary "$D/cswiktionary-20261201-pages-articles.xml" --downloaded <YYYY-MM-DD> --source-out "$D/source.tsv" --supplement-out "$D/supplement.tsv" --notice-out "$D/notice.txt"
node scripts/build-cs-morphology.mts --source "$D/source.tsv" --supplement "$D/supplement.tsv" --source-date <YYYY-MM-DD> --coverage full --slot 2 --notice "$D/notice.txt" --out src/search/lexical/morphology/cs-data-v2.ts
```

2. Format the output.
3. Import the new module in `live.ts` and append it to `CS_LEXICON_DATA_VERSIONS`.

The new data version changes the analyzer identity, so every Czech scope gets a new structured
profile fingerprint and its active generation is rebuilt, while the previous version keeps
serving the generation in service. Remove the previous module once no active generation uses it.
The unit tests run this path with a generated synthetic lexicon of more than 5,000 folded forms;
no real dictionary is shipped.

## Data version

The data version is `<source date>.<first 8 hex digits of the SHA-256 of the coverage, lexeme
identities, forms and postings>`. It is part of the analyzer identity and of the structured
profile fingerprint, so new data needs a new generation, and a module edited by hand (including
its coverage label) does not load. A new data version is added as a new module next to the
previous one and appended to `CS_LEXICON_DATA_VERSIONS` in `live.ts`; the previous version stays
loadable until no active generation uses it.
