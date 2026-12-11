# EasySink 1.0「书中之书」后端与接口实施方案

> **受众**：后端工程师（可与前端工程师基于本文第 2 节的接口契约并行开发）。
> **前置必读**：`AGENTS.md`、`GLOSSARY.md`、[A-spec.md](./A-spec.md)。
> **配套文档**：[前端与交互实施方案](./plan-frontend.md)。

---

## 1. 总体原则与范围划分

1. **零破坏兼容**：所有既有接口（`/api/documents`、`/api/library/books`、`/api/progress`、`/api/collections`、`/api/stats` 等）保持原字段和语义不变，仅通过**新增接口或向后兼容的新增字段**提供能力。
2. **严格复用既有表与空间判定（一期不做表结构迁移）**：
   - **少儿空间判定**：`document` 表**没有** `reading_space` 列；统一复用 `src/wise_reader/picturebook_edition.py` 的 `children_document_ids(store)`（与 `src/wise_reader/app.py:236/241/261` 完全一致），严禁新建平行字段或重复实现规则。
   - **既有数据表**：
     - `wr_session_time(id, doc_id, seconds, at)`：每次阅读心跳的 UTC ISO 时间戳（带 `+00:00`）；
     - `wr_progress(doc_id, scroll_ratio, updated_at)`：续读位置；
     - `reading_log(doc_id, ..., finished_at)`：主动「结束阅读 / 标记全书读完」记录（注意时间列名为 `finished_at`，见 `src/wise_reader/store.py:80,267`）；
     - `wr_archive(doc_id, archived_at)`：归档状态；
     - `wr_book` / `wr_chapter(book_id, doc_id, idx, title)`：书籍与章节映射；
     - `wr_collection`（`kind='word' | 'excerpt'`）与 `wr_collection_feedback`（按 `key(snapshot, "feedback")` 关联 `understood` 掌握反馈）。
3. **遵循 `AGENTS.md` 反膨胀原则**：只在 HTTP 边界做 Pydantic 校验；内部相信 SQLite 事务；不吞异常；尊重各插件开关（严禁跨插件绕过开关读表）；不在服务端调用付费 AI。

### 分期清单
- **第一期（一期必做，支撑 A1–A6 完整上线）**：
  1. `GET /api/progress/reading-now`（A1 成人书房「在读」按书去重列表，排除读完与归档）
  2. `GET /api/stats/summary`（按本地自然日、按整书、按 `space` 聚合阅读时长，支撑 A5 左页七日柱图/整书排行与 A6 今日共读时长）
  3. 统一阅读状态计算函数 + 暴露 `reading_state` / `progress_percent` / `last_read_at` 到 `GET /api/library/books` 与 `GET /api/documents`（顺手把 `GET /api/library/books` 现有的逐书查章节 N+1 改为批量查询）
  4. `GET /api/collections?kind=word` 必做两项补充：批量关联 `wr_collection_feedback` 附带 `understood: bool | null`，并在响应顶层返回 `week_new_count: int`
  5. 为 `wr_session_time` 与 `wr_progress` 补幂等索引
- **第二期（逐项单独立项，不阻塞一期上线）**：
  - 外部笔记解析与导入（Kindle `My Clippings.txt` / 微信读书 / Readwise CSV / Markdown）
  - 本机信号相关书接口（同作者 / 共同词语收藏 / 笔记提及）
  - 跨书全库检索接口（书名 / 作者 / 正文 / 笔记）
  - 生词间隔复习队列接口（`due_count` / 复习提交）与词典音标 `phonetic`

---

## 2. 第一期接口契约（前后端共享真相）

> 前端工程师直接按本节 URL、参数与 JSON Schema 对接，任何字段变更须双方同步更新本节。

### 2.1 A1「在读」按书去重列表：`GET /api/progress/reading-now`
- **归属模块**：`src/wise_reader/plugins/progress.py`（受 `require_plugin("progress")` 保护）
- **定位说明**：仅服务成人书房 A1（少儿绘本续读仍在 `localStorage` 且走 `/api/picturebook/shelf`，不提供无意义的 `space=children` 参数）。
- **Query 参数**：
  - `limit: int = 5`（范围 `1..20`，默认 `5`）
- **业务规则（严格对齐 `GLOSSARY.md`「阅读状态」）**：
  1. 用 `children_document_ids(store)` 排除少儿空间文档，排除 `wr_archive` 中的已归档文档；PDF 书须满足 `pdf.visible(book_id)`。
  2. 复用第 2.3 节同一份 `compute_reading_states()`：仅保留 `reading_state == "reading"` 的书籍或独立文章（自动排除 `finished` 与 `unread`）。
  3. **按书去重**：同一 `book_id` 下有多条 `wr_progress` 时，仅保留 `updated_at` 最新的一章。
  4. 按 `updated_at DESC` 排序，截取 `limit` 条。
  5. 为每条附带一句精简续读摘录 `snippet`（约 80–120 字符，复用 `_excerpt()` 首句逻辑，避免前端为右页 4–5 本书额外发多次 `/excerpt` 请求）。
- **响应 Schema (`200 OK`)**：
```json
{
  "items": [
    {
      "item_type": "book",
      "book_id": 12,
      "doc_id": 45,
      "title": "Dune",
      "author": "Frank Herbert",
      "source": "epub",
      "chapter_index": 12,
      "chapter_count": 48,
      "chapter_title": "Chapter 12",
      "scroll_ratio": 0.37,
      "book_percent": 25,
      "snippet": "Soon he would have to choose, and the choice would bind him more tightly to this planet…",
      "updated_at": "2026-12-10T14:22:08+00:00"
    }
  ]
}
```
  - 独立文章时：`item_type = "article"`, `book_id = null`, `chapter_index = null`, `chapter_count = null`, `chapter_title = ""`, `book_percent = round(scroll_ratio * 100)`。
  - 边界情况：无在读书返回 `{"items": []}`；若 `library` 插件关闭，全部文档按 `item_type = "article"` 退化返回，不报 500。

---

### 2.2 A5 左页 & A6 今日共读：`GET /api/stats/summary`
- **归属模块**：`src/wise_reader/plugins/stats.py`（受 `require_plugin("stats")` 保护）
- **保留兼容**：既有 `GET /api/stats`（`seconds`, `document_count`, `known_count`, `unknown_count`, `by_document`）保持原样不动。
- **Query 参数**：
  - `days: int = 7`（范围 `1..90`，默认 `7`）
  - `tz_offset_minutes: int = 0`（范围 `-840..840`，浏览器传 `-new Date().getTimezoneOffset()`）
  - `space: Literal["standard", "children", "all"] = "standard"`
- **聚合规则**：
  1. **空间过滤**：用 `children_ids = children_document_ids(ctx.store)` 过滤 `wr_session_time.doc_id`（`children` 仅保留 `doc_id in children_ids`；`standard` 排除 `children_ids`；`all` 不过滤）。
  2. **本地自然日切分**：`wr_session_time.at` 为带 `+00:00` 的 UTC ISO 时间，按 `tz_offset_minutes` 换算为本地日期 `YYYY-MM-DD`。
  3. `today_seconds`：本地日期等于「今天」的总秒数（A6 调用 `days=1&space=children` 直接消费此值；依赖前端一期在 `picturebook-fox-reading.js` 补齐绘本阅读心跳写入 `wr_session_time`）。
  4. `period_seconds`：最近 `days` 个本地自然日（含今天）的总秒数。
  5. `daily`：固定返回长度等于 `days` 的连续日期数组（从早到晚，无阅读的天补 `0`）。
  6. `top_books`（最多 5 条）：将同一本书所有章节（通过 `wr_chapter.book_id`）的阅读秒数归并到整本书；独立文章按 `doc_id` 单独计算；按累计秒数降序。
  7. **尊重 `collections` 插件开关**：仅当 `ctx.store.is_plugin_enabled("collections", True)` 为真时（见 `runtime.py:35`、`collections.py:158`），才查询该书/篇最新一条未删除的 `wr_collection(kind='excerpt')` 填充 `quote`（≤ 140 字符）；**`collections` 关闭时必须直接返回 `quote: null`，严禁绕过插件开关读取收藏表**。
- **响应 Schema (`200 OK`)**：
```json
{
  "space": "standard",
  "today_seconds": 720,
  "period_seconds": 22320,
  "total_seconds": 84600,
  "daily": [
    { "date": "2026-12-05", "weekday": 6, "seconds": 1800 },
    { "date": "2026-12-06", "weekday": 0, "seconds": 3600 },
    { "date": "2026-12-07", "weekday": 1, "seconds": 1200 },
    { "date": "2026-12-08", "weekday": 2, "seconds": 2940 },
    { "date": "2026-12-09", "weekday": 3, "seconds": 1500 },
    { "date": "2026-12-10", "weekday": 4, "seconds": 4200 },
    { "date": "2026-12-11", "weekday": 5, "seconds": 7080 }
  ],
  "top_books": [
    {
      "item_type": "book",
      "book_id": 12,
      "doc_id": 45,
      "title": "Dune",
      "author": "Frank Herbert",
      "seconds": 31260,
      "quote": "A prophecy can be a powerful thing."
    }
  ]
}
```
  - `weekday` 为 `0`（周日）..`6`（周六），与 JS `Date.getDay()` 一致。

---

### 2.3 A2 目录「阅读状态」单一计算来源（兼修 `list_books` N+1）
- **新增共享纯函数**（例如 `src/wise_reader/reading_state.py`）：`compute_reading_states(store)`，供 `progress.py`、`library.py`、`app.py` 共用。
- **精确定义（对齐 `GLOSSARY.md:58`、`store.py:80` 与插件隔离规则）**：
  - 先检查 `progress_enabled = store.is_plugin_enabled("progress", True)`：
    - **`progress` 关闭时**：严禁读取 `wr_progress` 表；仅依据 `reading_log` 判定——状态只有 `"finished"`（`progress_percent = 100`）与 `"unread"`（`progress_percent = 0`）两种，`last_read_at` 仅取 `reading_log.finished_at`（与现有 `web/app.js:488` 及 A1 降级路径保持一致）。
    - **`progress` 开启时**：
      - 独立篇章：`doc_id in finished_doc_ids`（来自 `reading_log`）或 `scroll_ratio >= 0.98` → `"finished"`；有 `wr_progress` 记录但未读完 → `"reading"`；否则 `"unread"`。
      - 书籍：任一章节 `doc_id in finished_doc_ids`，或全部章节 `scroll_ratio >= 0.98` → `"finished"`；至少一章有 `wr_progress` → `"reading"`；否则 `"unread"`。
      - `progress_percent`: `int`（`unread` 为 `0`，`finished` 为 `100`，`reading` 书籍按章节均摊进度、独立文章按 `round(scroll_ratio * 100)`，范围 `0..99`）。
      - `last_read_at`: `str | null`，取 `max(wr_progress.updated_at, reading_log.finished_at)`（注意是 `reading_log.finished_at`，不是 `created_at`）。
- **暴露位置**：
  - `GET /api/library/books`：每本书对象附加 `reading_state`、`progress_percent`、`last_read_at`。**同时把 `list_books()`（`src/wise_reader/plugins/library.py:25`）现有的逐书查 `wr_chapter` 改为单次批量查询并按 `book_id` 分组，彻底消除 N+1**。
  - `GET /api/documents`：每篇文档对象附加 `reading_state`、`progress_percent`、`last_read_at`（单次批量加载 `wr_progress` 与 `reading_log` 到 dict）。

---

### 2.4 A4 词汇表契约：`GET /api/collections?kind=word`
- **归属模块**：`src/wise_reader/collections.py`、`src/wise_reader/plugins/collections.py`
- **字段名严格对齐现有代码（`src/wise_reader/collections.py:89`）**：
  - 已有字段保持不变：`my_meaning`（我的释义，字符串）、`explanation`（采用解释或基础词注 `{ text, source, kind } | null`）、`explanation_history`（历史数组）、`quote`（原句）、`anchor`、`doc_id`、`book_id`、`created_at`。
- **一期必做两项补充**：
  1. **批量附加语境掌握态 `understood`**：当 `kind == "word"` 时，对本页返回条目批量计算 `dedupe = key(entry, "feedback")`，用**单次** `SELECT dedupe, data FROM wr_collection_feedback WHERE deleted=0 AND dedupe IN (...)` 查出对应反馈，向每条记录附加只读字段 `understood: bool | null`（取 `data.get("understood")`，无记录时为 `null`）。前端点击切换时直接调用既有 `POST /api/collections/feedback`（`{ doc_id, anchor, understood: true | false }`）。
  2. **响应顶层必返 `week_new_count: int`**：收藏列表是分页的（`limit <= 200`），前端无法自行准确统计全库本周新增；当 `kind == "word"` 时由服务端按 SQL `COUNT(*)` 统计最近 7 天新增未删除词语收藏总数并返回 `week_new_count`（`kind` 非 `word` 时可省略或为 `null`）。
- **音标 `phonetic`**：一期不做，留待二期扩展。

---

### 2.5 索引检查（幂等迁移）
- `src/wise_reader/plugins/stats.py` `migrate()` 补充：
  ```sql
  CREATE INDEX IF NOT EXISTS wr_session_time_at ON wr_session_time(at);
  CREATE INDEX IF NOT EXISTS wr_session_time_doc ON wr_session_time(doc_id);
  ```
- `src/wise_reader/plugins/progress.py` `migrate()` 补充：
  ```sql
  CREATE INDEX IF NOT EXISTS wr_progress_updated ON wr_progress(updated_at DESC);
  ```

---

## 3. 第二期独立立项能力（一期不实现）

1. **外部笔记汇集**：`POST /api/collections/import-external`（Kindle `My Clippings.txt` / 微信读书 / Readwise CSV / Markdown 解析、去重与来源保留，不伪造原文锚点）。
2. **本机信号相关书**：`GET /api/discovery/related?book_id=...`（同作者、共同词语收藏、笔记提及，零 AI 调用）。
3. **跨书全库检索**：`GET /api/search?q=...&scope=all|books|notes|words`。
4. **生词间隔复习与音标**：复习队列接口 + `stardict.db` 批量音标。

---

## 4. 后端验收标准（pytest）

所有测试仅使用 `tests/conftest.py` 临时数据库，**严禁触碰正式/预览书库**。

1. `tests/test_reading_now.py`（新增）：
   - 同一本书 3 个章节均有 `wr_progress` → `GET /api/progress/reading-now` 仅返回 1 条（最新章节）且 `snippet` 非空；
   - 调用 `POST /api/documents/{doc_id}/finish` 标记全书读完后，该书从 `reading-now` 消失，且在 `GET /api/library/books` 与 `GET /api/documents` 中断言其 `reading_state == "finished"`、`last_read_at` 非空（来自 `reading_log.finished_at`）；
   - 归档后从 `reading-now` 消失；
   - `source="picturebook:..."` 少儿文档被 `children_document_ids(store)` 自动排除在 `reading-now` 之外；
   - 关闭 `library` 插件后不报 500，降级返回篇章列表；
   - 关闭 `progress` 插件后，`GET /api/documents` 与 `GET /api/library/books` 不读 `wr_progress`，仅按 `reading_log` 返回 `"finished"` / `"unread"`（绝不返回 `"reading"`）。
2. `tests/test_stats_summary.py`（新增）：
   - 跨 UTC 零点但属于同一本地自然日（如 `tz_offset_minutes=480`）的心跳归入当天；
   - `daily` 恒返回 `days` 项，无阅读日为 `0`；
   - 同书多章节心跳正确归并到 `top_books` 同一本书；
   - 造真实 `source="picturebook:test"` 少儿文档并写入心跳，断言 `space=children` 与 `space=standard` 严格按 `children_document_ids(store)` 隔离；
   - 关闭 `collections` 插件后，`top_books[].quote` 必须为 `null`（不绕过插件开关）。
3. `tests/test_collections_vocabulary.py`（新增或扩充 `test_anchors_and_collections.py`）：
   - `GET /api/collections?kind=word` 返回 `week_new_count`（即使 `limit=1` 分页仍返回全库近 7 天准确计数）；
   - 写入 `POST /api/collections/feedback`（`understood=true`）后，`GET /api/collections?kind=word` 对应条目返回 `understood: true`，未反馈条目返回 `understood: null`。
4. 既有全量回归：`.venv/bin/python scripts/regression.py --backend-only` 全部通过。
