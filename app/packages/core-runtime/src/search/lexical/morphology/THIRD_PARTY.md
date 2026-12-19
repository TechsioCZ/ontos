# Czech morphology lexicon: data provenance

## What is included

`cs-data-v2.ts` ships Czech word forms derived from Majka "Czech Limited" 2.0 and Czech Wiktionary
under CC BY-SA 4.0: 52,645 lexemes and 519,313 forms, data version `2026-12-19.f862df65`, coverage
`full`. `CS_LEXICON_PACK_V2` holds the `CsLexiconData` JSON text compressed with raw deflate at
level 9 and base64-encoded (`deflate-raw-base64`), with the CC BY-SA 4.0 notice in `notice`.
`cs-data-v2-part-1.ts` (500,326 bytes) and `cs-data-v2-part-2.ts` (490,954 bytes) each hold at
most 500,000 base64 characters. The pack comes with the
generated `cs-data-v2-meta.ts`, which records the data version, coverage, format version, content
SHA-256 and the lexeme and form counts. `cs-data-v1.ts` (the seed) stays loadable as the superseded
version and reports coverage `seed`; its text is described below.

The offline converter `scripts/convert-cs-lexicon-sources.mts` and `scripts/build-cs-morphology.mts`
built the V2 modules from the real sources on 2026-12-19.

The federation remote runs from fetched bytes and cannot read adjacent files. `live.ts` bundles
TypeScript modules because Lean Core follows only JavaScript and TypeScript imports: a JSON import
prevented it from proving which files run only on Node. Core must also load on workerd and browsers.
Asynchronous unpacking runs once per process using `Base64` from `effect/encoding`,
`DecompressionStream('deflate-raw')` and `TextDecoder`, without Node built-ins. Raw deflate avoids
platform-specific gzip headers on macOS and Linux. Invalid data leaves Czech morphology unavailable
and scope evidence fold-only.

The files in `tests/fixtures/cs-lexicon/` (`wiktionary.xml`, `source.tsv`, `supplement.tsv`) and
`MAJKA_FIXTURE_ENTRIES` in `tests/support/cs-lexicon-fixture.ts` are hand-written test data
authored in this repository, not taken from Majka or Wiktionary. The first line of `source.tsv`
and `supplement.tsv` is the header the converter writes for any input and does not mean that the
fixture files contain Majka or Wiktionary data.

`cs-data-v1.ts` is generated from the seed lexicon authored in this repository for TechsioCZ/ontos
#1599. The reviewed seed text is `CS_SEED_SOURCE` in `scripts/build-cs-morphology.mts`. It holds
nine lexemes with their full paradigms: `židle`, `stěna`, `stůl`, `polštář`, `držák`, `televizor`,
`dřevo` (nouns) and `dětský`, `dřevěný` (adjectives). The forms were written by hand from standard
Czech declension and were not copied from a dictionary, corpus, model or website.

Version 1 reports coverage `seed`. It proves the mechanism and the mandatory fixtures of #1639 and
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
into the data file's `notice` field by `build-cs-morphology.mts --notice <file>`.

Conversion rules:

- Majka nouns (`k1`), adjectives (`k2`) and verbs (`k5`) only; eN forms go to column 4;
- every entry starts with the `^` word-start arc, which is not part of the form; the entry
  separator is `:`;
- generated compound words (paths that enter the shared second-part automaton that all `-` arcs
  point to) are skipped;
- lemmas or forms that are not all lowercase are dropped;
- seed lemma and part-of-speech pairs are dropped from both sources;
- Wiktionary contributes only Substantivum (cs) and Adjektivum (cs) tables in the čeština section,
  and only for lemmas Majka lacks;
- no d2/d3 adjective degree or verb reduction was needed: the data first shipped on 2026-12-19 as
  a 6,481,779-byte module, then as a 753,359-byte Brotli JSON file and finally as raw-deflate
  TypeScript pack modules that same day. The data version stayed the same.

The real conversion read 3,164,174 Majka entries against the page's 3,393,080
wordform+lemma+tag triplets (6.7% fewer). They differ because compounds identical to the
second-part automaton, for example koupelnový and bezdrátový, are not separable; Wiktionary
supplies such lemmas. The converter log records 38,191 source rows and 14,454 supplement rows,
with skipped tag 0, pos 16,892, name 85,932, no-forms 1,534 and negated-conflict 0; the builder
log records 52,645 lexemes at data version `2026-12-19.f862df65`.

Licence decision: the official download page https://nlp.fi.muni.cz/ma/, retrieved 2026-12-19,
states CC BY-SA 4.0 in the "Czech Limited, version 2.0" section that links `majka-com.w-lt`.
Page lines 105, 107, 117 and 118 verbatim:

```
				<li><h3 id='czech'>Czech Limited, version 2.0 (<a href="http://raslan2011.nlp-consulting.net/program/paper05.pdf">tagset reference</a>)</h3>
    	            <li><a href='majka-com.w-lt'>data</a> for assigning lemmata and tags to analyzed word forms,</li>
					<li>LICENSE: <a rel="license" href="http://creativecommons.org/licenses/by-sa/4.0/">
			            <img alt="Creative Commons License" src="http://i.creativecommons.org/l/by-sa/4.0/88x31.png" />Creative Commons Attribution-ShareAlike 4.0 International License</a></li>
```

That statement on the distributor's own page is the licence of the file. A binary automaton
carrying no licence text is normal. The downloaded file `majka-com.w-lt` has SHA-256
`a876aa313e351c2fa2c842361fbb27755d4e6f8d5d3443bbe4152670e98bb344` and 1,065,180 bytes. The gate
was decided this way on 2026-12-19 by the orchestrator for the owner, under the owner's answer
that legal approved it.

The Czech Wiktionary dump is `cswiktionary-20261201-pages-articles.xml` (49,283,265-byte `.bz2`,
349,611,159-byte XML), SHA-256
`b3b8dc5dcef3ec6e43347443a48a816ddb8774ff283ac93a4c0b771ae8e780e4`. Its `<siteinfo>` carries no
licence element, and its page `Wikislovník:Autorské právo` (revision 6824, 2005) only points to
Wikipedia. The licence gate written for the dump therefore did not hold: the literal
`creativecommons.org/licenses/by-sa/4.0` URL grep returned 0 matches because the old project text
carries CC BY-SA 3.0. CC BY-SA 3.0 text from before the 2023 terms change may be adapted under
CC BY-SA 4.0, so the derived file is CC BY-SA 4.0.

The licence is stated on the official dump download page https://dumps.wikimedia.org/legal.html,
retrieved 2026-12-19, saved page SHA-256
`3c0d0485455a489af64983a5c13349970718a8f12e056479d40a15311ca7653e`. Page lines 16 and 17
verbatim:

```
<p>Except as discussed below, all original textual content is licensed under the <a href="https://www.gnu.org/licenses/fdl-1.3.html" title="GNU Free Documentation License">
GNU Free Documentation License</a> (GFDL) and the <a href="https://creativecommons.org/licenses/by-sa/4.0/" title="Creative Commons Attribution-Share-Alike 4.0 License">Creative Commons Attribution-Share-Alike 4.0 License</a>. Some text may be available only under the Creative Commons license; see our <a href="https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use">Terms of Use</a> for details. Text written by some authors may be released under additional licenses or into the public domain.</p>
```

The other CC BY-SA 4.0 lines on that page (19, 24 and 26) concern images, Wikidata and
Wikifunctions. That statement on the distributor's own page is the licence of the dump: the gate
was decided this way on 2026-12-19 by the orchestrator, for the owner.

## How data is produced

`scripts/build-cs-morphology.mts` converts tab-separated text into a data module or, with
`--packed`, into a pack module, payload parts and metadata. It downloads nothing. Input:
one lexeme per line: lemma, part of speech (`adjective`, `noun`, `verb`), forms separated by spaces
or commas, and optionally a fourth column with the negated forms.

Regenerate the seed module:

```
node scripts/build-cs-morphology.mts --source-date 2026-12-04 --coverage seed \
  --out src/search/lexical/morphology/cs-data-v1.ts
```

Build a larger lexicon from a caller-supplied, signed-off source:

```
node scripts/build-cs-morphology.mts --source <lexicon.tsv> --source-date <YYYY-MM-DD> \
  --coverage full --packed --out src/search/lexical/morphology/cs-data-v<slot>.ts --slot <slot> \
  [--supplement <supplement.tsv>] [--without-seed] [--notice <file>]
```

`--packed --out <file>.ts` writes `<file>.ts`, `<file>-part-<n>.ts` and `<file>-meta.ts` and
removes stale parts. Without `--packed`, `--out <file>.ts` writes a data module such as `cs-data-v1.ts`.

`--coverage full` is refused unless `--source` names a lexicon that contributes lexemes of its own:
the seed, alone or with a supplement, is always coverage `seed`. A defect in a row is reported with
its line and the source it belongs to (the built-in seed or the file path).

The seed rows are included by default. A lemma and part of speech pair repeated across the seed,
source, or supplement is rejected with the later row’s file and line. Remove the overlapping row
from the reviewed TSV, or merge the seed vocabulary into the reviewed source and use
`--without-seed`. The script
writes TypeScript formatting the repository formatter accepts; run the formatter on the output. A
unit test checks that `cs-data-v1.ts` is exactly what the script makes from the seed text.

The data holds the lookup as it is served: the lexeme identities, the folded forms sorted and
front-coded, and the lexeme ids of each form. Nothing is folded, parsed or sorted at start. The
current version is unpacked and validated when the process starts; a superseded version is read
only when a profile with its identity is first resolved.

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

Memory of one loaded data version is the module or data text plus the decoded lookup. The lookup is
four typed arrays and nothing per form: two bytes per code unit of the folded forms, eight bytes
per form and four bytes per form-lexeme pair. Its size is measured on those arrays and reported as
`coverage.indexBytes`; the seed takes 1,956 bytes. A process holds the current version and every
superseded version that an active generation still resolves. Data that breaks a limit loads as
unavailable with reason `cs-lexicon-<code>`, never as matching without morphology. The full-coverage
V2 pack, payload parts and metadata total 993,509 bytes.

## Importing the real sources

The steps below produced the V2 pack, payload parts and metadata on 2026-12-19.

1. Download the sources and convert them. Run from app/packages/core-runtime. The `sed` output
   must name `by-sa/4.0` and link `majka-com.w-lt` in the Czech Limited section; both `shasum`
   outputs must equal the recorded values; the Wikimedia legal page grep must print the CC BY-SA 4.0 line.

```
D=$(mktemp -d /tmp/d26-dict-src.XXXXXX)
curl -fL --proto '=https' -o "$D/majka.html" https://nlp.fi.muni.cz/ma/
sed -n 105,119p "$D/majka.html"
curl -fL --proto '=https' -o "$D/majka-com.w-lt" https://nlp.fi.muni.cz/ma/majka-com.w-lt
shasum -a 256 "$D/majka-com.w-lt"; ls -l "$D/majka-com.w-lt"
curl -fL --proto '=https' -o "$D/wikimedia-legal.html" https://dumps.wikimedia.org/legal.html
grep -n -i -E 'by-sa|Attribution-Share' "$D/wikimedia-legal.html"
shasum -a 256 "$D/wikimedia-legal.html"
curl -fL --proto '=https' -o "$D/cswiktionary-20261201-pages-articles.xml.bz2" https://dumps.wikimedia.org/cswiktionary/20261201/cswiktionary-20261201-pages-articles.xml.bz2
bunzip2 -k "$D"/*.bz2
node --max-old-space-size=4096 scripts/convert-cs-lexicon-sources.mts --majka "$D/majka-com.w-lt" --wiktionary "$D/cswiktionary-20261201-pages-articles.xml" --downloaded 2026-12-19 --source-out "$D/source.tsv" --supplement-out "$D/supplement.tsv" --notice-out "$D/notice.txt"
node --max-old-space-size=4096 scripts/build-cs-morphology.mts --source "$D/source.tsv" --supplement "$D/supplement.tsv" --source-date 2026-12-19 --coverage full --slot 2 --notice "$D/notice.txt" --packed --out src/search/lexical/morphology/cs-data-v2.ts
```

2. Check the generated modules; the builder already formats them.
3. Import the pack module in `live.ts`, add it to `shippedPacks` and register its metadata in
   `CS_LEXICON_DATA_VERSIONS`.

The new data version changes the analyzer identity, so every Czech scope gets a new structured
profile fingerprint and its active generation is rebuilt, while the previous version keeps
serving the generation in service. Remove the previous data file once no active generation uses
it. The unit tests also run this path with a generated synthetic lexicon of more than 5,000 folded
forms.

## Data version

The data version is `<source date>.<first 8 hex digits of the SHA-256 of the coverage, lexeme
identities, forms and postings>`. It is part of the analyzer identity and of the structured
profile fingerprint, so new data needs a new generation, and a data file edited by hand (including
its coverage label) does not load. A new version is added as a new data file and meta module next
to the previous one, registered in `CS_LEXICON_DATA_VERSIONS` and the shipped readers in
`live.ts`; the previous version stays loadable until no active generation uses it.
