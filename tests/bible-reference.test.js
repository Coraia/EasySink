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

test("recognizes full Gospel and Epistle titles only with explicit chapters (#168)", () => {
  assert.deepEqual(
    compact("First Epistle to the Corinthians, 10:32; 11:22; 12:28"),
    [
      ["First Epistle to the Corinthians, 10:32", "1Cor", 10, 32, 32],
      ["11:22", "1Cor", 11, 22, 22],
      ["12:28", "1Cor", 12, 28, 28],
    ],
  );
  assert.deepEqual(compact("Second Epistle to Timothy, 2:15"), [
    ["Second Epistle to Timothy, 2:15", "2Tim", 2, 15, 15],
  ]);
  assert.deepEqual(compact("Gospel according to John, 3:16"), [
    ["Gospel according to John, 3:16", "John", 3, 16, 16],
  ]);
  assert.deepEqual(compact("Epistle to the Romans, 8:28"), [
    ["Epistle to the Romans, 8:28", "Rom", 8, 28, 28],
  ]);

  for (const prose of [
    "The First Epistle to the Corinthians, written by Paul, is central here.",
    "The Gospel according to John, unlike the Synoptics, begins with the Word.",
    "An Epistle to the Romans, loosely speaking, is a letter.",
  ]) {
    assert.deepEqual(compact(prose), [], prose);
  }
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

test("continues book context across comparative connectors such as comp. (#166)", () => {
  assert.deepEqual(
    compact("Deut. 4:10; 18:16, comp. 5:22,23; I Kings 8:1,2,3,5;"),
    [
      ["Deut. 4:10", "Deut", 4, 10, 10],
      ["18:16", "Deut", 18, 16, 16],
      ["5:22", "Deut", 5, 22, 22],
      ["23", "Deut", 5, 23, 23],
      ["I Kings 8:1", "1Kgs", 8, 1, 1],
      ["2", "1Kgs", 8, 2, 2],
      ["3", "1Kgs", 8, 3, 3],
      ["5", "1Kgs", 8, 5, 5],
    ],
  );
  assert.deepEqual(compact("Deut. 4:10; comp. Exod. 19:5"), [
    ["Deut. 4:10", "Deut", 4, 10, 10],
    ["Exod. 19:5", "Exod", 19, 5, 5],
  ]);
  assert.deepEqual(compact("Deut. 4:10, comp. Exod. 19:5"), [
    ["Deut. 4:10", "Deut", 4, 10, 10],
    ["Exod. 19:5", "Exod", 19, 5, 5],
  ]);

  const byBlock = bibleReferencesAcrossBlocks([
    { id: "p1", type: "paragraph", text: "Deut. 4:10, comp." },
    { id: "p2", type: "paragraph", text: "5:22,23." },
  ]);
  assert.deepEqual(
    byBlock.get("p1")[0].passages.map(({ book, chapter, first, last }) => [book, chapter, first, last]),
    [
      ["Deut", 4, 10, 10],
      ["Deut", 5, 22, 22],
      ["Deut", 5, 23, 23],
    ],
  );
  assert.equal(byBlock.get("p1")[0].group, byBlock.get("p2")[0].group);
});

test("recognizes single-chapter books without explicit chapter numbers (#167)", () => {
  assert.deepEqual(
    compact("Philemon 2. Philem. 2, 6; Philemon 1:2; Jude 14-15; Jude 3; 14-15; Obad. 10; 2 John 7; 3 Jn. 4; 犹 14."),
    [
      ["Philemon 2", "Phlm", 1, 2, 2],
      ["Philem. 2", "Phlm", 1, 2, 2],
      ["6", "Phlm", 1, 6, 6],
      ["Philemon 1:2", "Phlm", 1, 2, 2],
      ["Jude 14-15", "Jude", 1, 14, 15],
      ["Jude 3", "Jude", 1, 3, 3],
      ["14-15", "Jude", 1, 14, 15],
      ["Obad. 10", "Obad", 1, 10, 10],
      ["2 John 7", "2John", 1, 7, 7],
      ["3 Jn. 4", "3John", 1, 4, 4],
      ["犹 14", "Jude", 1, 14, 14],
    ],
  );
  for (const bad of ["Jude 1998", "Jude 2:1", "Philemon 2a"]) {
    assert.deepEqual(compact(bad), [], bad);
  }
});

test("recognizes book names followed by a comma while ignoring ordinary prose (#193)", () => {
  const expectedFour = [
    ["Acts, 14:23", "Acts", 14, 23, 23],
    ["15:6", "Acts", 15, 6, 6],
    ["22", "Acts", 15, 22, 22],
    ["16:4", "Acts", 16, 4, 4],
  ];
  assert.deepEqual(compact("Acts, 14:23; 15:6,22; 16:4"), expectedFour);
  assert.deepEqual(
    compact("in Acts, 14:23; 15:6,22; 16:4 we read"),
    expectedFour,
  );
  assert.deepEqual(compact("elders in Acts, 14:23"), [
    ["Acts, 14:23", "Acts", 14, 23, 23],
  ]);
  assert.deepEqual(
    compact(
      "Rom., 5:12; I Cor., 10:32; Matt., x. 15; Deut. 4:10, comp. Acts, 14:23; Philemon, 2; Acts，14:23",
    ),
    [
      ["Rom., 5:12", "Rom", 5, 12, 12],
      ["I Cor., 10:32", "1Cor", 10, 32, 32],
      ["Matt., x. 15", "Matt", 10, 15, 15],
      ["Deut. 4:10", "Deut", 4, 10, 10],
      ["Acts, 14:23", "Acts", 14, 23, 23],
      ["Philemon, 2", "Phlm", 1, 2, 2],
      ["Acts，14:23", "Acts", 14, 23, 23],
    ],
  );

  const bridged = bibleReferencesAcrossBlocks([
    { id: "p1", type: "paragraph", text: "elders in Acts," },
    { id: "p2", type: "paragraph", text: "14:23; 15:6,22; 16:4." },
  ]);
  assert.deepEqual(
    bridged
      .get("p1")[0]
      .passages.map(({ book, chapter, first, last }) => [
        book,
        chapter,
        first,
        last,
      ]),
    [
      ["Acts", 14, 23, 23],
      ["Acts", 15, 6, 6],
      ["Acts", 15, 22, 22],
      ["Acts", 16, 4, 4],
    ],
  );

  for (const prose of [
    "Acts, and",
    "Acts, the",
    "in Acts, and in Romans, we find this teaching",
    "in Acts, i.e. the apostles",
    "in Acts, vv. 3-5",
    "in Acts, 14",
    "in Acts, 1998",
    "Jude, 1998",
    "Jude, 2:1",
    "Philemon, 2a",
  ]) {
    assert.deepEqual(compact(prose), [], prose);
  }
});
