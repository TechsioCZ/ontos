import { fileURLToPath } from 'node:url';

import { Effect, FileSystem, Option } from 'effect';

import { CS_SEED_SOURCE } from '../../scripts/build-cs-morphology.mts';
import { buildCsLexiconData } from '../../src/search/lexical/morphology/cs-lexicon.ts';

/**
 * Encodes hand-written Majka "Czech Limited" 2.0 automaton entries into the binary format read by
 * scripts/convert-cs-lexicon-sources.mts. Every entry is a form, `:`, the clue, `:` and the tag,
 * behind a single `^` word-start arc at the root.
 */

const MAJKA_GTL = 3;
const MAJKA_FINAL = 1;
const MAJKA_LAST = 2;
const MAJKA_NEXT = 4;
const MAJKA_COMPOUND_LABEL = 0x2d;
const MAJKA_HEADER = [0x5c, 0x66, 0x73, 0x61, 5, 0x5f, 0x2b, MAJKA_GTL, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

interface MajkaTrieArc {
  child?: MajkaTrieNode;
  final: boolean;
}

interface MajkaTrieNode {
  readonly arcs: Map<number, MajkaTrieArc>;
}

const iso88592Bytes = (): ReadonlyMap<string, number> => {
  const decoder = new TextDecoder('iso-8859-2');
  const bytes = new Map<string, number>();
  for (let value = 0; value < 256; value += 1) {
    bytes.set(decoder.decode(Uint8Array.of(value)), value);
  }
  return bytes;
};

const MAJKA_BYTE_OF_CHAR = iso88592Bytes();

const byteOfChar = (char: string): number => Option.getOrThrow(Option.fromUndefinedOr(MAJKA_BYTE_OF_CHAR.get(char)));

const buildMajkaTrie = (entries: readonly string[]): MajkaTrieNode => {
  const root: MajkaTrieNode = { arcs: new Map() };
  for (const entry of entries) {
    const labels = Array.from(entry, byteOfChar);
    let node = root;
    for (const [index, label] of labels.entries()) {
      let arc = node.arcs.get(label);
      if (arc === undefined) {
        arc = { final: false };
        node.arcs.set(label, arc);
      }
      if (index === labels.length - 1) {
        arc.final = true;
      } else {
        const existing = arc.child;
        if (existing === undefined) {
          const child: MajkaTrieNode = { arcs: new Map() };
          arc.child = child;
          node = child;
        } else {
          node = existing;
        }
      }
    }
  }
  return root;
};

const patchMajkaArc = (dict: number[], arcOffset: number, childOffset: number, flags: number): void => {
  const value = childOffset * 8 + flags;
  dict[arcOffset + 1] = value % 256;
  dict[arcOffset + 2] = Math.floor(value / 256) % 256;
  dict[arcOffset + 3] = Math.floor(value / 65_536) % 256;
};

const emitMajkaNode = (node: MajkaTrieNode, dict: number[], emitted: Map<MajkaTrieNode, number>): void => {
  const arcs = [...node.arcs.entries()].toSorted(([left], [right]) => left - right);
  const last = arcs.at(-1);
  const pending: { readonly arcOffset: number; readonly child: MajkaTrieNode; readonly flags: number }[] = [];
  emitted.set(node, dict.length);
  for (const [label, arc] of arcs.slice(0, -1)) {
    const flags = arc.final ? MAJKA_FINAL : 0;
    const arcOffset = dict.length;
    dict.push(label, flags, 0, 0);
    if (arc.child !== undefined) {
      const existing = emitted.get(arc.child);
      if (existing === undefined) {
        pending.push({ arcOffset, child: arc.child, flags });
      } else {
        patchMajkaArc(dict, arcOffset, existing, flags);
      }
    }
  }
  if (last !== undefined) {
    const [label, arc] = last;
    const flags = (arc.final ? MAJKA_FINAL : 0) + MAJKA_LAST;
    if (arc.child === undefined) {
      dict.push(label, flags, 0, 0);
    } else {
      const existing = emitted.get(arc.child);
      if (existing === undefined) {
        dict.push(label, flags + MAJKA_NEXT);
        emitMajkaNode(arc.child, dict, emitted);
      } else {
        const arcOffset = dict.length;
        dict.push(label, flags, 0, 0);
        patchMajkaArc(dict, arcOffset, existing, flags);
      }
    }
  }
  for (const { arcOffset, child, flags } of pending) {
    const existing = emitted.get(child);
    if (existing === undefined) {
      const childOffset = dict.length;
      emitMajkaNode(child, dict, emitted);
      patchMajkaArc(dict, arcOffset, childOffset, flags);
    } else {
      patchMajkaArc(dict, arcOffset, existing, flags);
    }
  }
};

const attachMajkaCompound = (
  root: MajkaTrieNode,
  compounds: { readonly heads: readonly string[]; readonly tails: readonly string[] },
): void => {
  const tailRoot = buildMajkaTrie(compounds.tails);
  for (const head of compounds.heads) {
    const labels = [...Array.from(head, byteOfChar), MAJKA_COMPOUND_LABEL];
    let node = root;
    for (const [index, label] of labels.entries()) {
      let arc = node.arcs.get(label);
      if (arc === undefined) {
        arc = { final: false };
        node.arcs.set(label, arc);
      }
      if (index === labels.length - 1) {
        arc.child = tailRoot;
        for (const [tailLabel, tailArc] of tailRoot.arcs) {
          node.arcs.set(
            tailLabel,
            tailArc.child === undefined ? { final: tailArc.final } : { child: tailArc.child, final: tailArc.final },
          );
        }
      } else {
        const child = arc.child ?? { arcs: new Map() };
        arc.child = child;
        node = child;
      }
    }
  }
};

export const encodeMajkaAutomaton = (
  entries: readonly string[],
  type: 1 | 129,
  compounds?: { readonly heads: readonly string[]; readonly tails: readonly string[] },
): Uint8Array => {
  const root = buildMajkaTrie(entries);
  if (compounds !== undefined) {
    attachMajkaCompound(root, compounds);
  }
  const dict = [0, 0, 0, 0, 0x5e, 6];
  emitMajkaNode(root, dict, new Map());
  const header = [...MAJKA_HEADER];
  header[8] = type;
  return Uint8Array.from([...header, ...dict]);
};

export const MAJKA_FIXTURE_COMPOUNDS = {
  heads: ['černo'],
  tails: ['bílý:A:k2eAgMnSc1d1', 'bílá:Bý:k2eAgFnSc1d1'],
};

export const MAJKA_FIXTURE_ENTRIES: readonly string[] = [
  'lampa:A:k1gFnSc1',
  'lampy:Ba:k1gFnSc2',
  'lampami:Da:k1gFnPc7',
  'lampou:Ca:k1gFnSc',
  'stolní:A:k2eAgFnSc1d1',
  'stolních:C:k2eAgFnPc2d1',
  'nestolní:Istolní:k2eNgFnSc1d1',
  'svítit:A:k5eAaImF',
  'svítí:Bit:k5eAaImIp3nS',
  'nesvítí:Hsvítit:k5eNaImIp3nS',
  'židlemi:De:k1gFnPc7',
  'Praha:A:k1gFnSc1',
  'rychle:A:k6eAd1',
];

const fixturePath = (name: string): string => fileURLToPath(new URL(`../fixtures/cs-lexicon/${name}`, import.meta.url));

/**
 * The full Czech lexicon built from the converted fixture TSVs plus the seed, for lookup tests.
 * Reads the files through the Effect FileSystem service, so callers need NodeServices.layer.
 */
export const csLexiconFixtureData = Effect.suspend(() =>
  Effect.gen(function* buildFixtureData() {
    const fileSystem = yield* FileSystem.FileSystem;
    const source = yield* fileSystem.readFileString(fixturePath('source.tsv'));
    const supplement = yield* fileSystem.readFileString(fixturePath('supplement.tsv'));
    return yield* buildCsLexiconData({
      coverage: 'full',
      sourceDate: '2026-12-19',
      sources: [CS_SEED_SOURCE, source, supplement],
    });
  }),
);
