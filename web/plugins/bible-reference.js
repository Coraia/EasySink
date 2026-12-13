const books = `
Gen|Genesis Ge Gn|创世记 創世記 创 創
Exod|Exodus Exo Ex|出埃及记 出埃及記 出
Lev|Leviticus Le Lv|利未记 利未記 利
Num|Numbers Nu Nm|民数记 民數記 民
Deut|Deuteronomy Deu Dt|申命记 申命記 申
Josh|Joshua Jos|约书亚记 約書亞記 书 書
Judg|Judges Jdg Jud|士师记 士師記 士
Ruth|Rut Ru|路得记 路得記 得
1Sam|1 Samuel 1 Sa 1 Sm|撒母耳记上 撒母耳記上 撒上
2Sam|2 Samuel 2 Sa 2 Sm|撒母耳记下 撒母耳記下 撒下
1Kgs|1 Kings 1 Kgs 1 Ki|列王纪上 列王紀上 王上
2Kgs|2 Kings 2 Kgs 2 Ki|列王纪下 列王紀下 王下
1Chr|1 Chronicles 1 Chron 1 Ch|历代志上 歷代志上 代上
2Chr|2 Chronicles 2 Chron 2 Ch|历代志下 歷代志下 代下
Ezra|Ezr|以斯拉记 以斯拉記 拉
Neh|Nehemiah Ne|尼希米记 尼希米記 尼
Esth|Esther Est|以斯帖记 以斯帖記 斯
Job|Jb|约伯记 約伯記 伯
Ps|Psalms Psalm Psa Pss|诗篇 詩篇 诗 詩
Prov|Proverbs Pro Pr|箴言 箴
Eccl|Ecclesiastes Ecc Eccles|传道书 傳道書 传 傳
Song|Song of Solomon Song of Songs Canticles Cant SOS|雅歌 歌
Isa|Isaiah Is|以赛亚书 以賽亞書 赛 賽
Jer|Jeremiah Je Jr|耶利米书 耶利米書 耶
Lam|Lamentations La|耶利米哀歌 哀歌 哀
Ezek|Ezekiel Eze Ezk|以西结书 以西結書 结 結
Dan|Daniel Da Dn|但以理书 但以理書 但
Hos|Hosea Ho|何西阿书 何西阿書 何
Joel|Jl|约珥书 約珥書 珥
Amos|Am|阿摩司书 阿摩司書 摩
Obad|Obadiah Ob|俄巴底亚书 俄巴底亞書 俄
Jonah|Jon|约拿书 約拿書 拿
Mic|Micah Mi|弥迦书 彌迦書 弥 彌
Nah|Nahum Na|那鸿书 那鴻書 鸿 鴻
Hab|Habakkuk Hb|哈巴谷书 哈巴谷書 哈
Zeph|Zephaniah Zep|西番雅书 西番雅書 番
Hag|Haggai Hg|哈该书 哈該書 该 該
Zech|Zechariah Zec|撒迦利亚书 撒迦利亞書 亚 亞
Mal|Malachi Ml|玛拉基书 瑪拉基書 玛 瑪
Matt|Matthew Mt Mat|马太福音 馬太福音 太
Mark|Mk Mar Mr|马可福音 馬可福音 可
Luke|Lk Lu Luk|路加福音 路
John|Jn Jhn Joh|约翰福音 約翰福音 约 約
Acts|Act Ac|使徒行传 使徒行傳 徒
Rom|Romans Ro Rm|罗马书 羅馬書 罗 羅
1Cor|1 Corinthians 1 Co|哥林多前书 哥林多前書 林前
2Cor|2 Corinthians 2 Co|哥林多后书 哥林多後書 林后 林後
Gal|Galatians Ga|加拉太书 加拉太書 加
Eph|Ephesians Ep|以弗所书 以弗所書 弗
Phil|Philippians Php Pp|腓立比书 腓立比書 腓
Col|Colossians Co|歌罗西书 歌羅西書 西
1Thess|1 Thessalonians 1 Thes 1 Th|帖撒罗尼迦前书 帖撒羅尼迦前書 帖前
2Thess|2 Thessalonians 2 Thes 2 Th|帖撒罗尼迦后书 帖撒羅尼迦後書 帖后 帖後
1Tim|1 Timothy 1 Ti|提摩太前书 提摩太前書 提前
2Tim|2 Timothy 2 Ti|提摩太后书 提摩太後書 提后 提後
Titus|Tit|提多书 提多書 多
Phlm|Philemon Philem Phm|腓利门书 腓利門書 门 門
Heb|Hebrews He|希伯来书 希伯來書 来 來
Jas|James Jam|雅各书 雅各書 雅
1Pet|1 Peter 1 Pe 1 Pt|彼得前书 彼得前書 彼前
2Pet|2 Peter 2 Pe 2 Pt|彼得后书 彼得後書 彼后 彼後
1John|1 Jn 1 Jno|约翰一书 約翰一書 约一 約一
2John|2 Jn 2 Jno|约翰二书 約翰二書 约二 約二
3John|3 Jn 3 Jno|约翰三书 約翰三書 约三 約三
Jude|Jud|犹大书 猶大書 犹 猶
Rev|Revelation Apoc|启示录 啟示錄 启 啟
`;

const aliases = new Map();
const patterns = [];
for (const row of books.trim().split("\n")) {
  const [id, english, chinese] = row.split("|");
  const spaced = english.match(
    /(?:[1-3] )?[A-Za-z]+(?: of (?:Solomon|Songs))?/g,
  );
  for (const name of [id, ...spaced, ...chinese.split(" ")]) {
    const match = /^([1-3])\s*(.*)$/.exec(name);
    if (match) {
      const [, ordinal, title] = match;
      for (const prefix of [ordinal, ["", "I", "II", "III"][ordinal]]) {
        const key = prefix + title;
        aliases.set(key.toLowerCase(), id);
        patterns.push(prefix + "\\.?\\s*" + title);
      }
    } else {
      aliases.set(name.replace(/\s/g, "").toLowerCase(), id);
      patterns.push(name.replaceAll(" ", "\\s+"));
    }
  }
}

const longAliases = [
  ["Gospel according to Matthew", "Matt"],
  ["Gospel according to Mark", "Mark"],
  ["Gospel according to Luke", "Luke"],
  ["Gospel according to John", "John"],
  ["Gospel of Matthew", "Matt"],
  ["Gospel of Mark", "Mark"],
  ["Gospel of Luke", "Luke"],
  ["Gospel of John", "John"],
  ["Acts of the Apostles", "Acts"],
  ["Epistle to the Romans", "Rom"],
  ["First Epistle to the Corinthians", "1Cor"],
  ["Second Epistle to the Corinthians", "2Cor"],
  ["Epistle to the Galatians", "Gal"],
  ["Epistle to the Ephesians", "Eph"],
  ["Epistle to the Philippians", "Phil"],
  ["Epistle to the Colossians", "Col"],
  ["First Epistle to the Thessalonians", "1Thess"],
  ["Second Epistle to the Thessalonians", "2Thess"],
  ["First Epistle to Timothy", "1Tim"],
  ["Second Epistle to Timothy", "2Tim"],
  ["Epistle to Titus", "Titus"],
  ["Epistle to Philemon", "Phlm"],
  ["Epistle to the Hebrews", "Heb"],
  ["Epistle of James", "Jas"],
  ["First Epistle of Peter", "1Pet"],
  ["Second Epistle of Peter", "2Pet"],
  ["First Epistle of John", "1John"],
  ["Second Epistle of John", "2John"],
  ["Third Epistle of John", "3John"],
  ["Epistle of Jude", "Jude"],
  ["Revelation of John", "Rev"],
  ["Apocalypse of John", "Rev"],
];
for (const [name, id] of longAliases) {
  aliases.set(name.replace(/\s/g, "").toLowerCase(), id);
  patterns.push(name.replaceAll(" ", "\\s+"));
}

const bookPattern = new RegExp(
  String.raw`(?<![\p{L}\p{N}_/])(?:${patterns
    .filter((p) => /^[A-Za-z0-9]/.test(p))
    .sort((a, b) => b.length - a.length)
    .join("|")})\.?(?:,(?=\s*(?:\d|[ivxlcdm]+\.\s))|(?=\s|\d))|(?:${patterns
    .filter((p) => !/^[A-Za-z0-9]/.test(p))
    .sort((a, b) => b.length - a.length)
    .join("|")})(?=\s*\d)`,
  "giu",
);
const nextBookPattern = new RegExp(bookPattern.source, "iyu");
const chapterPattern = /\s*(?:(\d{1,3})\s*:\s*|([ivxlcdm]+)\.\s+)/iy;
const versePattern =
  /\s*(\d{1,3})(?:\s*[-–—]\s*(\d{1,3}))?(?![A-Za-z\d\-–—]|\.\d|\/\d|\s*[-–—]|\s*:\s*\d)/y;
const separator = /\s*([;,])\s*(?:(?:(?:comp|cf|cp)\.(?:\s+also)?|also)\s+)?/iy;
const SINGLE_CHAPTER_MAX_VERSE = new Map([
  ["Obad", 21],
  ["Phlm", 25],
  ["2John", 13],
  ["3John", 14],
  ["Jude", 25],
]);

function at(pattern, text, index) {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function roman(value) {
  const letters = value.toUpperCase();
  if (!/^(?:C?)(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/.test(letters)) return 0;
  const digits = [...letters].map(
    (letter) => ({ C: 100, L: 50, X: 10, V: 5, I: 1 })[letter],
  );
  return digits.reduce(
    (sum, digit, i) => sum + (digit < digits[i + 1] ? -digit : digit),
    0,
  );
}

export function bibleReferences(source) {
  const text = source.replace(/[０-９：；，．]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) - 0xfee0),
  );
  const references = [];
  for (const book of text.matchAll(bookPattern)) {
    if (book.index < (references.at(-1)?.end ?? 0)) continue;
    const id = aliases.get(book[0].replace(/[.,\s]/g, "").toLowerCase());
    const singleMax = SINGLE_CHAPTER_MAX_VERSE.get(id) || 0;
    const passages = [];
    let start = book.index;
    let location = book.index + book[0].length;
    let inherited = 0;
    while (true) {
      if (passages.length) {
        const offset = text.slice(location).search(/\S|$/);
        if (at(nextBookPattern, text, location + offset)) break;
      }
      const chapterToken = at(chapterPattern, text, location);
      const chapter = chapterToken
        ? chapterToken[1]
          ? Number(chapterToken[1])
          : roman(chapterToken[2])
        : inherited || (singleMax ? 1 : 0);
      if (!chapter || chapter > 150 || (singleMax && chapter !== 1)) break;
      const verse = at(
        versePattern,
        text,
        location + (chapterToken?.[0].length ?? 0),
      );
      if (!verse) break;
      const first = Number(verse[1]),
        last = Number(verse[2] ?? verse[1]);
      if (first < 1 || last < first || last > (singleMax || 176)) break;
      const end = verse.index + verse[0].length;
      passages.push({ start, end, book: id, chapter, first, last });
      const next = at(separator, text, end);
      if (!next) break;
      start = location = next.index + next[0].length;
      inherited = next[1] === "," ? chapter : 0;
    }
    if (passages.length)
      references.push({
        start: book.index,
        end: passages.at(-1).end,
        passages,
      });
  }
  return references;
}

const PROSE_BLOCK_TYPES = new Set(["paragraph", "list-item", "blockquote"]);
const SKIP_BRIDGE_TYPES = new Set(["footnote"]);
const CHAPTER_HEAD = /^\s*(?:(?:(?:comp|cf|cp)\.(?:\s+also)?|also)\s+)?(?:\d{1,3}\s*[:：]|[ivxlcdm]+\.\s+\d)/i;
const VERSE_HEAD = /^\s*(?:(?:(?:comp|cf|cp)\.(?:\s+also)?|also)\s+)?\d{1,3}\b/i;
const TRAILING_SEP = /^\s*([;,])(?:\s*(?:(?:comp|cf|cp)\.(?:\s+also)?|also))?\s*$/i;

export function bibleReferencesAcrossBlocks(blocks) {
  const byBlock = new Map();
  for (const block of blocks) {
    const text = block.text || "";
    byBlock.set(
      block.id,
      bibleReferences(text).map((ref) => ({
        ...ref,
        blockId: block.id,
        text: text.slice(ref.start, ref.end),
      })),
    );
  }
  let prev = null;
  for (const block of blocks) {
    const type = block.type || "paragraph";
    if (SKIP_BRIDGE_TYPES.has(type)) continue;
    if (!PROSE_BLOCK_TYPES.has(type)) {
      prev = null;
      continue;
    }
    if (prev) {
      const prevText = prev.text || "";
      const nextText = block.text || "";
      if (prevText.trim() && nextText.trim()) {
        const prevList = byBlock.get(prev.id);
        const nextList = byBlock.get(block.id);
        const lastPrev = prevList.at(-1);
        const sepMatch = lastPrev
          ? TRAILING_SEP.exec(prevText.slice(lastPrev.end))
          : null;
        const extendingLast = Boolean(sepMatch);
        const nextCanContinue = extendingLast
          ? sepMatch[1] === ","
            ? VERSE_HEAD.test(nextText)
            : CHAPTER_HEAD.test(nextText)
          : CHAPTER_HEAD.test(nextText);
        if (nextCanContinue) {
          const prevStart = extendingLast
            ? lastPrev.start
            : (lastPrev?.end ?? 0);
          const tail = prevText.slice(prevStart);
          const nextHead = nextText.slice(0, 400);
          const split = tail.length + 1;
          const bridged = bibleReferences(`${tail} ${nextHead}`).find(
            (ref) => ref.start < tail.length && ref.end > split,
          );
          if (bridged) {
            const part1Start = prevStart + bridged.start;
            const part1End = prevStart + tail.trimEnd().length;
            const part2Start = nextText.length - nextText.trimStart().length;
            const part2End = bridged.end - split;
            if (part1Start < part1End && part2Start < part2End) {
              const fullText = `${prevText.slice(part1Start, part1End)} ${nextText.slice(part2Start, part2End)}`;
              const part1 = {
                start: part1Start,
                end: part1End,
                passages: bridged.passages,
                blockId: prev.id,
                text: fullText,
              };
              const part2 = {
                start: part2Start,
                end: part2End,
                passages: bridged.passages,
                blockId: block.id,
                text: fullText,
              };
              const group = [part1, part2];
              part1.group = group;
              part2.group = group;
              if (extendingLast) prevList[prevList.length - 1] = part1;
              else prevList.push(part1);
              byBlock.set(block.id, [
                part2,
                ...nextList.filter((item) => item.start >= part2End),
              ]);
            }
          }
        }
      }
    }
    prev = block;
  }
  return byBlock;
}
