import assert from "node:assert/strict";
import test from "node:test";
import {
  bibleReferences,
  bibleReferencesAcrossBlocks,
} from "../web/plugins/bible-reference.js";

const compact = (text) =>
  bibleReferences(text)
    .flatMap(({ passages }) => passages)
    .map(({ start, end, book, chapter, first, last }) => [
      text.slice(start, end),
      book,
      chapter,
      first,
      last,
    ]);

test("parses the CCEL Hodge edition's chapter and list forms", () => {
  assert.deepEqual(compact("📖 Matt. x. 15; xi. 20-24."), [
    ["Matt. x. 15", "Matt", 10, 15, 15],
    ["xi. 20-24", "Matt", 11, 20, 24],
  ]);
  assert.deepEqual(compact("Rom. v. 18, 19; 1 Cor. ii. 10-16."), [
    ["Rom. v. 18", "Rom", 5, 18, 18],
    ["19", "Rom", 5, 19, 19],
    ["1 Cor. ii. 10-16", "1Cor", 2, 10, 16],
  ]);
  assert.deepEqual(compact("Ps. xciv. 8-10; Ps.\nxix. 1-4."), [
    ["Ps. xciv. 8-10", "Ps", 94, 8, 10],
    ["Ps.\nxix. 1-4", "Ps", 19, 1, 4],
  ]);
});

test("parses English and Chinese aliases and explicit chapter carry-over", () => {
  assert.deepEqual(
    compact("见羅馬書５：１２–２１；６：３，另 John 3:16; 林前 15:3"),
    [
      ["羅馬書５：１２–２１", "Rom", 5, 12, 21],
      ["６：３", "Rom", 6, 3, 3],
      ["John 3:16", "John", 3, 16, 16],
      ["林前 15:3", "1Cor", 15, 3, 3],
    ],
  );
});

test("ignores dates, plain numbers, non-Bible titles and malformed references", () => {
  for (const text of [
    "3:16, 2025-03-16, § 6.3, vv. 3-5",
    "Pol. iii. 8. Deor. ii. 28.",
    "Rom. 5:21–6:3",
    "Rom. vv. 3; John 3:1760",
    "https://example.com/Rom.5:12",
    "I",
  ])
    assert.deepEqual(compact(text), [], text);
});

test("recognizes compact Roman book prefixes without treating I as a citation", () => {
  assert.deepEqual(
    compact(
      "IJohn 4:2,3; IIJohn 1:9; IIIJohn 1:2; IICor 5:17; IPet. 5:2; IPet.5:2,3",
    ),
    [
      ["IJohn 4:2", "1John", 4, 2, 2],
      ["3", "1John", 4, 3, 3],
      ["IIJohn 1:9", "2John", 1, 9, 9],
      ["IIIJohn 1:2", "3John", 1, 2, 2],
      ["IICor 5:17", "2Cor", 5, 17, 17],
      ["IPet. 5:2", "1Pet", 5, 2, 2],
      ["IPet.5:2", "1Pet", 5, 2, 2],
      ["3", "1Pet", 5, 3, 3],
    ],
  );
  assert.deepEqual(compact("I John 4:2; 1John 4:2. I saw John 3:16."), [
    ["I John 4:2", "1John", 4, 2, 2],
    ["1John 4:2", "1John", 4, 2, 2],
    ["John 3:16", "John", 3, 16, 16],
  ]);
});

test("groups inherited passages into one citation but leaves explicit books separate", () => {
  const text = "📖 Matt. x. 15; xi. 20-24; Rom. v. 18, 19.";
  assert.deepEqual(
    bibleReferences(text).map(({ start, end }) => text.slice(start, end)),
    ["Matt. x. 15; xi. 20-24", "Rom. v. 18, 19"],
  );
});

test("accepts a trailing colon introducing a quotation while rejecting malformed triple colons (#160)", () => {
  assert.deepEqual(
    compact('found in Phil. 2:9-11: “Wherefore also God highly exalted Him…”'),
    [["Phil. 2:9-11", "Phil", 2, 9, 11]],
  );
  assert.deepEqual(compact('John 3:16: “For God so loved the world”'), [
    ["John 3:16", "John", 3, 16, 16],
  ]);
  assert.deepEqual(compact("约翰福音 3:16：「神爱世人」"), [
    ["约翰福音 3:16", "John", 3, 16, 16],
  ]);
  for (const bad of ["Rom. 5:1:2", "Rom. 5:1-2:3", "Rom. 5:1 : 2", "1:20"]) {
    assert.deepEqual(compact(bad), [], bad);
  }
});

test("bridges Bible references split across adjacent prose blocks and skips interstitial footnotes (#160)", () => {
  const b1 = {
    id: "pdf-p000380-b00006",
    type: "paragraph",
    text: "future blessed resurrection, Rom. 6:4,5,9; 8:11; I Cor.",
  };
  const fn = {
    id: "pdf-p000380-b00007",
    type: "footnote",
    text: "1. See also John 3:16.",
  };
  const b2 = {
    id: "pdf-p000381-b00001",
    type: "paragraph",
    text: "6:14; 15:20-22; II Cor. 4:10,11,14; Col. 2:12; I Thess. 4:14. (3) It is also connected.",
  };
  const byBlock = bibleReferencesAcrossBlocks([b1, fn, b2]);

  const r1 = byBlock.get(b1.id);
  assert.deepEqual(
    r1.map((c) => b1.text.slice(c.start, c.end)),
    ["Rom. 6:4,5,9; 8:11", "I Cor."],
  );
  assert.equal(r1[1].text, "I Cor. 6:14; 15:20-22");
  assert.deepEqual(
    r1[1].passages.map(({ book, chapter, first, last }) => [book, chapter, first, last]),
    [
      ["1Cor", 6, 14, 14],
      ["1Cor", 15, 20, 22],
    ],
  );

  const r2 = byBlock.get(b2.id);
  assert.deepEqual(
    r2.map((c) => b2.text.slice(c.start, c.end)),
    ["6:14; 15:20-22", "II Cor. 4:10,11,14", "Col. 2:12", "I Thess. 4:14"],
  );
  assert.equal(r2[0].text, "I Cor. 6:14; 15:20-22");
  assert.equal(r1[1].group, r2[0].group);

  // Footnote retains its own citation and does not interfere with body bridging.
  assert.deepEqual(
    byBlock.get(fn.id).map((c) => fn.text.slice(c.start, c.end)),
    ["John 3:16"],
  );

  // Non-citation cross-page prose and headings are unaffected.
  const plain = bibleReferencesAcrossBlocks([
    { id: "p1", type: "paragraph", text: "See Rom. 6:4; I Cor." },
    { id: "h1", type: "heading", text: "CHAPTER TWO" },
    { id: "p2", type: "paragraph", text: "6:14 begins a new topic." },
  ]);
  assert.deepEqual(
    plain.get("p1").map((c) => c.text),
    ["Rom. 6:4"],
  );
  assert.deepEqual(plain.get("p2"), []);

  const normal = bibleReferencesAcrossBlocks([
    { id: "a", type: "paragraph", text: "The letter to I Cor." },
    { id: "b", type: "paragraph", text: "is discussed in the next section." },
  ]);
  assert.deepEqual(normal.get("a"), []);
  assert.deepEqual(normal.get("b"), []);
});
