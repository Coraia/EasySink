import assert from "node:assert/strict";
import test from "node:test";
import { bibleReferences } from "../web/plugins/bible-reference.js";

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
