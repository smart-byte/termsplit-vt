#!/usr/bin/env node
// Generates blood/tsvt/unicode_tables.blood from Unicode Character
// Database files, reproducing the per-codepoint properties Ghostty derives
// through uucode (see ghostty src/build/uucode_config.zig `WidthComponent`
// and uucode src/x/config_x/wcwidth.zig, src/build/tables.zig):
//   width (0..2), width_zero_in_grapheme, grapheme_break_no_control class,
//   is_emoji_vs_base.
//
// Usage: node scripts/gen-vt-unicode-tables.mjs --ucd <dir> [--blood-out <file>]
// <dir> must contain: extracted/DerivedGeneralCategory.txt,
// extracted/DerivedEastAsianWidth.txt, auxiliary/GraphemeBreakProperty.txt,
// DerivedCoreProperties.txt, emoji/emoji-data.txt,
// emoji/emoji-variation-sequences.txt (the layout of unicode.org/Public/<v>/ucd).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ucd = opt("--ucd");
if (!ucd) {
  console.error("missing --ucd <dir>");
  process.exit(2);
}
const bloodOut = opt("--blood-out") ?? join(REPO_ROOT, "blood/tsvt/unicode_tables.blood");

const MAX = 0x110000;
const read = (rel) => readFileSync(join(ucd, rel), "utf8");

// Parse "lo..hi ; f1 ; f2 # comment" lines. `@missing` lines are applied in a
// first pass so explicit lines override them.
function parseRanges(text, apply) {
  const entries = [];
  for (const raw of text.split("\n")) {
    let line = raw;
    const missing = line.startsWith("# @missing:");
    if (missing) line = line.slice("# @missing:".length);
    const hash = line.indexOf("#");
    if (hash >= 0) line = line.slice(0, hash);
    line = line.trim();
    if (!line) continue;
    const fields = line.split(";").map((s) => s.trim());
    const [lo, hi] = fields[0].split("..");
    entries.push({
      lo: parseInt(lo, 16),
      hi: parseInt(hi ?? lo, 16),
      fields: fields.slice(1),
      missing,
    });
  }
  for (const e of entries) if (e.missing) apply(e.lo, e.hi, e.fields);
  for (const e of entries) if (!e.missing) apply(e.lo, e.hi, e.fields);
}
function fill(arr, lo, hi, value) {
  arr.fill(value, lo, hi + 1);
}

const GC = new Array(MAX); // two-letter general category
parseRanges(read("extracted/DerivedGeneralCategory.txt"), (lo, hi, f) => {
  for (let c = lo; c <= hi; c++) GC[c] = f[0];
});
const EAW = new Uint8Array(MAX); // 1 = W or F
parseRanges(read("extracted/DerivedEastAsianWidth.txt"), (lo, hi, f) =>
  fill(
    EAW,
    lo,
    hi,
    f[0] === "W" || f[0] === "F" || f[0] === "Wide" || f[0] === "Fullwidth" ? 1 : 0,
  ),
);
const GB_NAMES = [
  "Other",
  "Control",
  "Prepend",
  "CR",
  "LF",
  "Regional_Indicator",
  "SpacingMark",
  "L",
  "V",
  "T",
  "LV",
  "LVT",
  "ZWJ",
  "Extend",
];
const GB = new Uint8Array(MAX);
parseRanges(read("auxiliary/GraphemeBreakProperty.txt"), (lo, hi, f) => {
  const i = GB_NAMES.indexOf(f[0]);
  if (i < 0) throw new Error(`unknown Grapheme_Cluster_Break ${f[0]}`);
  fill(GB, lo, hi, i);
});
const INCB = new Uint8Array(MAX); // 0 none 1 extend 2 linker 3 consonant
const DEFAULT_IGNORABLE = new Uint8Array(MAX);
parseRanges(read("DerivedCoreProperties.txt"), (lo, hi, f) => {
  if (f[0] === "InCB") fill(INCB, lo, hi, { None: 0, Extend: 1, Linker: 2, Consonant: 3 }[f[1]]);
  else if (f[0] === "Default_Ignorable_Code_Point") fill(DEFAULT_IGNORABLE, lo, hi, 1);
});
const EMOJI_MODIFIER = new Uint8Array(MAX),
  EMOJI_MODIFIER_BASE = new Uint8Array(MAX),
  EXT_PICT = new Uint8Array(MAX);
parseRanges(read("emoji/emoji-data.txt"), (lo, hi, f) => {
  if (f[0] === "Emoji_Modifier") fill(EMOJI_MODIFIER, lo, hi, 1);
  else if (f[0] === "Emoji_Modifier_Base") fill(EMOJI_MODIFIER_BASE, lo, hi, 1);
  else if (f[0] === "Extended_Pictographic") fill(EXT_PICT, lo, hi, 1);
});
const VS_BASE = new Uint8Array(MAX); // has a text-style (FE0E) variation sequence
for (const raw of read("emoji/emoji-variation-sequences.txt").split("\n")) {
  const line = raw.split("#")[0].trim();
  if (!line) continue;
  const [seq, style] = line.split(";").map((s) => s.trim());
  const [base, vs] = seq.split(/\s+/);
  if (vs === "FE0E") {
    if (!style.startsWith("text")) throw new Error(line);
    VS_BASE[parseInt(base, 16)] = 1;
  }
}

// grapheme_break_no_control classes (uucode types_x/grapheme.zig order).
const CLASS = [
  "other",
  "prepend",
  "regional_indicator",
  "spacing_mark",
  "l",
  "v",
  "t",
  "lv",
  "lvt",
  "zwj",
  "zwnj",
  "extended_pictographic",
  "emoji_modifier_base",
  "emoji_modifier",
  "indic_conjunct_break_extend",
  "indic_conjunct_break_linker",
  "indic_conjunct_break_consonant",
  "indic_conjunct_break_linker_other",
];
const classIndex = Object.fromEntries(CLASS.map((n, i) => [n, i]));
const GB_TO_CLASS = {
  Other: "other",
  Control: "other",
  CR: "other",
  LF: "other",
  Prepend: "prepend",
  Regional_Indicator: "regional_indicator",
  SpacingMark: "spacing_mark",
  L: "l",
  V: "v",
  T: "t",
  LV: "lv",
  LVT: "lvt",
  ZWJ: "zwj",
};

let anomalies = 0;
const props = new Uint16Array(MAX);
for (let cp = 0; cp < MAX; cp++) {
  const gc = GC[cp] ?? "Cn";
  const gb = GB_NAMES[GB[cp]];
  // uucode wcwidth.zig
  let width;
  if (gc === "Cc" || gc === "Cs" || gc === "Zl" || gc === "Zp") width = 0;
  else if (cp === 0x00ad) width = 1;
  else if (DEFAULT_IGNORABLE[cp]) width = 0;
  else if (cp === 0x2e3a) width = 2;
  else if (cp === 0x2e3b) width = 3;
  else if (EAW[cp]) width = 2;
  else if (gb === "Regional_Indicator") width = 2;
  else width = 1;
  const standalone = cp === 0x20e3 ? 2 : width;
  const zeroInGrapheme =
    width === 0 || gc === "Mn" || gc === "Me" || gb === "V" || gb === "T" || gb === "Prepend";
  // uucode tables.zig grapheme_break derivation, then no-control mapping.
  let cls;
  if (EMOJI_MODIFIER[cp]) cls = "emoji_modifier";
  else if (EMOJI_MODIFIER_BASE[cp]) cls = "emoji_modifier_base";
  else if (EXT_PICT[cp]) cls = "extended_pictographic";
  else
    switch (INCB[cp]) {
      case 0:
        if (gb === "Extend") {
          if (cp !== 0x200c) anomalies++;
          cls = cp === 0x200c ? "zwnj" : "indic_conjunct_break_extend";
        } else cls = GB_TO_CLASS[gb];
        break;
      case 1:
        cls = cp === 0x200d ? "zwj" : "indic_conjunct_break_extend";
        break;
      case 2:
        // uucode keeps Grapheme_Cluster_Break=Other linkers out of `extend`.
        cls = gb === "Extend" ? "indic_conjunct_break_linker" : "indic_conjunct_break_linker_other";
        break;
      case 3:
        cls = "indic_conjunct_break_consonant";
        break;
    }
  // ghostty WidthComponent
  const ghosttyWidth = zeroInGrapheme && cls !== "prepend" ? 0 : Math.min(2, standalone);
  props[cp] =
    ghosttyWidth |
    ((zeroInGrapheme ? 1 : 0) << 2) |
    (classIndex[cls] << 3) |
    ((VS_BASE[cp] ? 1 : 0) << 8);
}
if (anomalies)
  console.error(`warning: ${anomalies} Extend code points with InCB=None other than ZWNJ`);

const rows = (arr, per) => {
  const lines = [];
  for (let i = 0; i < arr.length; i += per)
    lines.push("    " + arr.slice(i, i + per).join(", ") + ",");
  return lines.join("\n");
};
const version =
  /DerivedGeneralCategory-([\d.]+)\.txt/.exec(read("extracted/DerivedGeneralCategory.txt"))?.[1] ??
  "unknown";

// The Blood table numbers the distinct properties so that the number itself answers what printing
// asks first: bits 0-1 are the width, and bit 2 marks a scalar that never joins an earlier plain
// one (or, with width zero, a mark that always does).
const PLAIN = new Set(
  [
    "other",
    "lv",
    "lvt",
    "extended_pictographic",
    "emoji_modifier_base",
    "indic_conjunct_break_consonant",
  ].map((name) => classIndex[name]),
);
const MARK = classIndex.indic_conjunct_break_extend;
const kindOf = new Map();
const kindProps = new Array(256).fill(0);
const nextVariant = new Array(8).fill(0);
const kind = (cp) => {
  const p = props[cp];
  const width = p & 3;
  const zeroInCluster = (p >> 2) & 1;
  const cls = (p >> 3) & 31;
  const selector = cp === 0xfe0e || cp === 0xfe0f;
  // The Kitty graphics placeholder is printed on its own because its row gets a flag.
  const placeholder = cp === 0x10eeee;
  const sure = width
    ? !zeroInCluster && PLAIN.has(cls) && !placeholder
    : zeroInCluster && cls === MARK && !selector;
  const low = width | (sure ? 4 : 0);
  const key = (p << 3) | low;
  let id = kindOf.get(key);
  if (id === undefined) {
    id = low | (nextVariant[low]++ << 3);
    if (id > 255) throw new Error("property number does not fit u8");
    kindOf.set(key, id);
    kindProps[id] = p;
  }
  return id;
};
const bloodBlocks = [];
const bloodIndex = [];
const bloodBlockOf = new Map();
for (let block = 0; block < MAX >> 8; block++) {
  const cells = Array.from({ length: 256 }, (_, i) => kind((block << 8) | i));
  const key = cells.join(",");
  if (!bloodBlockOf.has(key)) {
    bloodBlockOf.set(key, bloodIndex.length / 256);
    bloodIndex.push(...cells);
  }
  bloodBlocks.push(bloodBlockOf.get(key));
}
// Both tables are as long as what their index can hold, so that reading them needs no checks: four
// bytes of UTF-8 can encode 0x1fffff, and seven bits are enough for the block number.
if (bloodIndex.length / 256 > 128) throw new Error("block number does not fit seven bits");
while (bloodIndex.length < 128 * 256) bloodIndex.push(0);
const surrogates = bloodBlocks[0xd8];
if (bloodIndex[surrogates * 256] & 7) throw new Error("surrogates must need care");
while (bloodBlocks.length < 0x2000) bloodBlocks.push(surrogates);
writeFileSync(
  bloodOut,
  `/// Generated by \`scripts/gen-vt-unicode-tables.mjs\` from Unicode ${version} data. Do not edit by hand.
///
/// \`UNICODE_KINDS\` holds one number per codepoint: bits 0-1 are the width, and bit 2 marks a scalar
/// that never joins a plain one before it or, with width zero, a mark that always does. The rest of
/// the number tells apart the entries of \`UNICODE_PROPERTIES\`: bits 0-1 width, bit 2 zero width
/// inside a cluster, bits 3-7 grapheme break class, bit 8 emoji variation-sequence base.
namespace tsvt

/// Version of the Unicode data behind widths and clusters.
pub const UNICODE_VERSION: str = "${version}"

/// Block number for each run of 256 codepoints. The ones past U+10FFFF read like surrogates.
priv const UNICODE_BLOCKS: [u8; ${bloodBlocks.length}] = [
${rows(bloodBlocks, 24)}
]

priv const UNICODE_KINDS: [u8; ${bloodIndex.length}] = [
${rows(bloodIndex, 24)}
]

priv const UNICODE_PROPERTIES: [u16; 256] = [
${rows(kindProps, 24)}
]
`,
);
console.log(
  JSON.stringify({ out: bloodOut, version, blocks: bloodBlocks.length, index: bloodIndex.length }),
);
