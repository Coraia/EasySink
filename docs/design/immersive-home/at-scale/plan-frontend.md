# EasySink 1.0「书中之书」前端与交互实施方案

> **受众**：前端工程师（与后端工程师基于 [plan-backend.md](./plan-backend.md) 第 2 节冻结契约双分支并行开发；后端未合入前通过集中式薄适配层诚实降级，严禁伪造不可推导的数据）。
> **前置必读**：`AGENTS.md`、`GLOSSARY.md`、[A-spec.md](./A-spec.md)、[`final/A1-now.jpg` – `final/A6-children.jpg`](./final/)。
> **技术栈红线**：纯原生 ES Modules + CSS（`web/` 下零框架、零第三方 UI/3D 库）；全部新增模块须被 `tests/test_web_module_graph.py` 解析通过。

---

## 1. 设计目标与架构纪律

1. **视觉忠实还原定稿**：对照 [`final/`](./final/) 六张定稿图与 [A-spec.md](./A-spec.md) 第 2 节色值表，直接消费 `web/style.css` 现有 `--paper` / `--bg`，做到首页与阅读页 **0 色差**、全文本对比度 **≥ 4.5:1**（淡底上实算 `5.71 / 5.73 / 5.82:1`，最低 `5.09:1`）。
2. **全站统一「书中之书」容器**：`A1 此刻`、`A2 目录`、`A3 批注`、`A4 词汇`、`A5 书目`、以及 `书房设置` 共用同一套双页书外壳（`web/study-book-shell.js` + `web/study-book.css`）。
3. **严格遵循 `AGENTS.md`**：
   - 一个状态机 + 一个 `AbortController` 管理路由切换、预览切换与翻页过渡，不叠加 epoch/flag；
   - 禁止空 `catch {}`（顺手修复 `web/plugins/stats.js:29` 现有的 `.catch(() => {})`）；
   - **静止 0% CPU/GPU**：任何页面静止 2 秒后 `running Web Animations === 0` 且 1 秒内 `rAF === 0`；
   - **入阅/回退无缝衔接**：新的轻盈入阅/返回过渡（~260ms）同样保证 `open / close ≤ 1px` 衔接与无假正文、不漏底页，且尊重 `prefers-reduced-motion`。

### 1.1 基于 `origin/main` 的改造起点（清理旧侧边栏外壳）
- `origin/main` 当前采用旧版左侧边栏（`<aside class="sidebar">`）+ 网格书架（`#article-grid .book-card`）+ 独立少儿书架（`web/reading-spaces.js`）。
- 本方案移除 `<aside class="sidebar">`，改为全站统一的「极简 4 图标顶栏 + 摊开双页书容器 + 右侧 5+1 横排书口索引」。
- 在 `web/mini-cover.js` 中用纯函数生成极简布面缩略封面（12 色精选布面 + 稳定书名哈希），供 A1 右页「在读」4 枚小封面使用（零外部图片依赖）。
- 同步更新受侧边栏移除影响的既有浏览器测试断言：
  - `tests/browser/ux-separation.spec.js`：将 `aside.sidebar a[href="#/labs"]` / `aside.sidebar a[href="#/evidence"]` 迁移到顶栏/设置侧栏对应的 `[data-dev-only]` 契约（顶栏与阅读器 `#tool-panel` 仍保持 `#/labs` 默认隐藏、`#dev-tools-enabled` 开启后可见；设置双页左侧对普通用户展示「插件与功能」）；同时按新首页（A1 此刻 / A2 目录）更新 `#article-grid` 位置断言。
  - `tests/browser/feedback.spec.js:660`：侧边栏移除后，从 `#/labs` 跳往 `#/ai` 的链接位于设置双页左侧目录栏（`AI 与语音`），同步更新对应选择器。

### 1.2 并行开发边界、薄适配模块与诚实降级
- **改动边界**：前端分支只改 `web/**`、`tests/browser/**` 与模块图测试（若需），不补后端接口；契约只认 [plan-backend.md](./plan-backend.md) 第 2 节。
- **集中式薄适配模块（`web/study-api.js`）**：将全部一期新接口与新字段访问集中到单一适配模块，禁止在各视图散落降级判断：
  - 新接口 `200` 且字段完整 → 走真实数据；
  - `404` 或新字段缺省 → 走**诚实降级**；
  - `5xx`、网络异常、数据矛盾 → **显式报错**，严禁静默降级或吞异常。
- **诚实降级规则（不承诺与新后端“完全一致”）**：
  - **A1 / A2 阅读状态与在读列表**：可由旧 `/api/progress`、`/api/documents`、`/api/library/books`、`/api/reading-log` 推导；
  - **A5 / A6 按天、按空间、按整书统计**：旧 `GET /api/stats` 无 `doc_id`、无时间戳、无空间维，不可准确推导——旧后端下显示「后端升级后可用」或隐藏 A6 共读时长徽标，**绝不显示假的 `0`**；
  - **A4 `understood`（与 `week_new_count` 缺省时）**：旧 `GET /api/collections?kind=word` 不关联 `wr_collection_feedback`（`POST /feedback` 为写接口），前端无法读出已有掌握态——旧后端下显式标记「待后端升级」或隐藏该项，**绝不伪造 `null`/`false` 状态**。

---

## 2. 完整路由表与既有契约保留

### 2.1 全站路由映射（核对现有代码，零遗漏）
| 空间 / 入口 | 规范路由 | 兼容/关联路由 | 说明 |
|---|---|---|---|
| **此刻**（默认首页） | `#/` | `#/history` | A1 此刻（0 本书时渲染空书房扉页） |
| **目录** | `#/library` | — | A2 目录（方案 1 状态天然分部） |
| **批注** | `#/notes` | `#/collections`、`#/bookmarks` | A3 批注（`#/bookmarks` 自动切至「书签」筛选；`#/collections` 默认落 A3 摘录，带 `?kind=word` 跳 A4） |
| **词汇** | `#/vocabulary` | — | A4 词汇（词语收藏术语表） |
| **书目** | `#/records` | `#/stats` | A5 书目（左阅读记录 + 右延伸书目） |
| **绘本**（亲子空间） | `#/children` | `#/living-book/:id`、`#/fox-story/:id` | A6 独立亲子绘本空间与动态绘本阅读器（隐藏成人 5 个书口标签） |
| **书房设置**（顶栏齿轮） | `#/profile` | `#/ai`、`#/labs`、`#/pdf-recycle`、`#/evidence` | 落在同一双页书容器内，左侧 28% 竖排索引导航（注意：历史上无 `#/settings`，无需额外兼容） |
| **正文阅读页** | `#/read/:id` | — | 现有阅读器不变（零色差无缝承接） |
| **保留的功能路由（原样保留）** | `#/book/:id`、`#/pdf/:id`、`#/pdf-status`、`#/jobs`、`#/login` | — | 书籍详情（`reader.js:274`、`library.js:184` 在用）、PDF 原版/状态页、后台任务页、本机访问锁登录页，全部保持原路由可用并复用干净纸页样式 |

### 2.2 必须保持不变的 DOM / 测试契约
- `header.top` 保留 `#new-reading`（`aria-label="＋ 添加阅读"`）、`#study-theme-cycle`（`aria-label="切换阅读纸色"`，关闭 `theme` 插件时隐藏）、`#shelf-search`（支持 `⌘K` 与直接输入）。
- **严格遵守 `35eef99` 开发者分离契约（`tests/browser/ux-separation.spec.js`）**：
  - `header.top a[href="#/labs"]`、`header.top a[href="#/evidence"]` 与阅读器 `#tool-panel a[href="#/labs"]` 默认隐藏，仅在 `#dev-tools-enabled` 开启后可见；
  - 在**设置双页左侧目录栏**直接对普通用户展示「插件与功能（`#/labs`）」，不破坏 `ux-separation.spec.js`。
- **PDF 导入实时刷新契约（`web/plugins/library.js`）**：A2 目录中的 PDF 书籍行保留 `data-card-key`、`[data-card-open]`、`[data-card-subtitle]`、`[data-card-action]`、`[data-card-status]`。
- **空态欢迎契约**：空书房扉页保留 `.welcome`、`#welcome-import`、`#try-sample`、`#try-grammar-sample`（有书时 `.welcome` 隐藏）。

---

## 3. 模块拆分与文件清单

| 文件 | 职责 |
|---|---|
| `web/study-book.css`（新增） | 「书中之书」双页容器、三纸色 token（直接消费 `var(--paper)` / `var(--bg)`）、中缝柔影、右侧 5+1 横排书口标签、A1–A6 与设置双页排版、响应式断点（≥1200 / 960–1199 / <960） |
| `web/study-book-shell.js`（新增） | 统一双页书壳、5+1 横排书口索引、插件关闭降级页、空书房空页渲染、页内翻页控件 |
| `web/study-page-turn.js`（新增） | 书口切换与页内翻页的 CSS 3D 纸页翻转（WAAPI，翻完即清理；reduced-motion 直接换页） |
| `web/study-api.js`（新增） | 集中式薄适配模块：统一封装一期新接口（`/api/progress/reading-now`、`/api/stats/summary`、`reading_state`、`understood`/`week_new_count`），严格区分 `200` 真实数据 / `404` 缺省诚实降级 / `5xx` 显式报错 |
| `web/mini-cover.js`（新增） | 纯函数 `bookStyle(item)` 与极简布面缩略封面（12 色精选布面色板，仅用于 A1 右页 4 枚小封面，零图片依赖） |
| `web/study-now.js`（新增） | A1 此刻（对接 `/api/progress/reading-now` + `/api/documents/{id}/progress/excerpt` + `/api/collections/resurface`；含 `progress` 关闭降级路径、0 本空扉页、1 本轻态） |
| `web/study-catalog.js`（新增） | A2 目录（方案 1 状态互斥三部，每部从 `1.` 独立编号；计数筛选、排序、检索、左缘 A–Z、宽屏 4 列 / 窄屏 2 列页内翻页、归档与外部书单） |
| `web/study-notes.js`（新增） | A3 批注（`全部 / 摘录划线 / 笔记 / 书签`，严格排除词语收藏；按书分节 + 左引文右页边笔记；保留导出、资料管理 `⋯`、AI 回顾） |
| `web/study-vocabulary.js`（新增） | A4 词汇（对接 `GET /api/collections?kind=word`；双页术语表 + 右页外侧靠近书口的 A–Z 索引；字段 `my_meaning` / `explanation` / `understood` / `week_new_count`） |
| `web/study-records.js`（新增） | A5 书目（左页对接 `GET /api/stats/summary`：本周总时长 + 七日柱图 + 整书用时最长与金句；右页一期版权页式留白预告） |
| `web/reading-heartbeat.js`（新增）、`web/plugins/stats.js`、`web/picturebook-fox-reading.js`（更新） | 将阅读会话心跳抽到独立模块 `web/reading-heartbeat.js`（导出 `startReadingHeartbeat(ctx, scope, docId)`），由 `web/plugins/stats.js`（`read` hook）与 `web/picturebook-fox-reading.js`（`mountFoxReading`，调用前判断 `ctx.enabled("stats")`）分别调用，避免绘本阅读器直接依赖插件目录；同步修掉原 `stats.js:29` 的空 `catch {}`（仅放行 `AbortError`，其余调用 `console.error` 显式暴露） |
| `web/reading-spaces.js` / `.css`（重构） | A6 绘本：直接以摊开双页书呈现绘本，隐藏 5 个成人书口标签；顶部接入 `GET /api/stats/summary?days=1&space=children`（`stats` 关闭时隐藏）；右上角 `🔒 家长` 长按 1 秒返回成人书房 + 家长区说明 |
| `web/app.js` / `web/index.html` / `web/style.css`（更新） | 移除旧 `<aside class="sidebar">`、改为极简 4 图标顶栏、挂载新路由、将设置页装入双页书壳 |

---

## 4. 逐屏核心交互与边界细节

### 4.1 全局外观、书口方向与插件关闭降级
- **纸色**：`--book-paper: var(--paper)`、`--book-desk: var(--bg)`；次级文字 `--book-muted` 为 `#625c53`（paper）/ `#65523d`（sepia）/ `var(--muted)`（night）。
- **书口标签**：严格固定 **5 个主标签（`此刻` `目录` `批注` `词汇` `书目`）+ 12px 间距 + 浅桦木色 `绘本`**，**一律横排两字**。
- **插件关闭降级数据路径（全路径可执行、不空挂）**：
  - `progress` 关闭 → A1 不调用 `/api/progress/*`，改为拉取 `GET /api/documents` + `GET /api/reading-log` 选最近未归档的一篇，再调用 `GET /api/documents/{id}?compact=true` 取前 3 个文本 block 作为左页开篇摘录，右页列出最近未归档书目。
  - `notes` / `collections` / `bookmarks` 部分关闭 → A3 隐藏对应左侧筛选器；三者全关 → `批注` 标签降灰，点击展示「批注相关功能已关闭」+「前往设置开启」。
  - `collections` 关闭 → `词汇` 标签降灰，点击展示开启引导；A1 不请求 `/resurface`。
  - `stats` 关闭 → `书目` 标签降灰，左页展示开启引导；**A6 绘本隐藏顶部「今天一起读了 N 分钟」徽标**（绝不显示假的 `0 分钟`）。
  - `theme` 关闭 → 隐藏顶栏台灯按钮。

### 4.2 A1 · 此刻
- 右页标题为 **「在读」**。
- 首次加载并行请求 `GET /api/progress/reading-now?limit=5` 与（若 `collections` 开启）`GET /api/collections/resurface`；取首项 `doc_id` 请求 `GET /api/documents/{doc_id}/progress/excerpt` 渲染左页正文与铅笔续读线。
- 点击右页另一行主体：用单个 `AbortController` 取消上一次请求并刷新左页预览；点击左页正文、`继续阅读 →` 或右页 `继续 →`：直接进入 `#/read/{doc_id}`。
- **边界态**：0 本书渲染空书房扉页（保留 `.welcome`、`#welcome-import`、`#try-sample`、`#try-grammar-sample`）；无在读书但有藏书时左页取最近未读书开篇摘录、右页列最近 4 本未读书；仅 1 本在读书时右页仍是只有一行的 `在读` 列表 + 「从顶栏 ＋ 放入下一本书」轻提示（不额外请求章节或笔记）；0 本书时 5+1 书口全部保留，`目录 / 批注 / 词汇 / 书目` 各自展示安静空页与 `＋ 放进第一本书`。

### 4.3 A2 · 目录
- 直接消费后端 `reading_state` / `progress_percent` / `last_read_at`。
- 互斥三部（`第一部 · 在读` / `第二部 · 未读` / `第三部 · 读完`），**每部各自从 `1.` 独立编号**。
- 顶部计数一键过滤；排序支持 `最近 / 书名 / 作者`；左缘竖排 `A–Z` 索引；宽屏 ≥1200px 双页 4 列、960–1199px 双页 2 列、`<960px` 单页 1 列，均页内翻页不整页纵滚；底部 `归档 N 本 →`（N=0 隐藏）与非空 `书单 N 本 →`。

### 4.4 A3 · 批注 & A4 · 词汇
- **A3 批注**：左侧筛选 `全部 / 摘录划线 / 笔记 / 书签`，只消费 `GET /api/collections?kind=excerpt`、`/api/notes`、`/api/bookmarks`，零词语重复；保留导出、资料管理 `⋯`、AI 回顾。
- **A4 词汇**：消费 `GET /api/collections?kind=word`，顶部展示 `全部 {total} · 本周新增 {week_new_count}`；每条释义按 **`my_meaning` → `explanation`（`kind==="context"`） → `explanation`（`dictionary`/`gloss`）** 展示并轻标来源；行尾按 `understood` 显示 **`✓ 已掌握`**（`true`）、**`○ 待巩固`**（`false`）或 **`○ 未反馈`**（`null`），点击在「已掌握 / 待巩固」间切换（未反馈时首次点击写 `true`，调用 `POST /api/collections/feedback` 只写 `true` 或 `false`，不回退到 `null`）；`A–Z` 索引位于**右页外侧靠近右侧书口**。

### 4.5 A5 · 书目 & A6 · 绘本
- **A5 书目**：左页调用 `GET /api/stats/summary?days=7&space=standard&tz_offset_minutes=${-new Date().getTimezoneOffset()}` 渲染本周总时长、七日静态柱图、按整书归并的 `用时最长`（有 `quote` 时在书名下方展示一行摘录；无则不占位）；右页一期安静版权页式留白预告。
- **A6 绘本**：
  - 绘本阅读器（`web/picturebook-fox-reading.js`）挂载时在 `ctx.enabled("stats")` 为真时调用独立模块 `web/reading-heartbeat.js` 的 `startReadingHeartbeat(ctx, scope, doc.id)`，使 `wr_session_time` 真实记录少儿绘本共读时长；
  - A6 首页调用 `GET /api/stats/summary?days=1&space=children&tz_offset_minutes=...` 显示「今天一起读了 N 分钟」（0 分钟时显示「开始今天的绘本时光」；`stats` 关闭时隐藏该徽标）；
  - 隐藏全部 5 个成人书口标签；右上角 `🔒 家长` 弹出轻量确认框，提供「长按 1 秒返回成人书房」（同时支持键盘 `Enter` 无障碍确认）+ 原少儿阅读计划说明。

---

## 5. 前端验收清单

1. **模块图与后端回归**：
   - `.venv/bin/python -m pytest tests/test_web_module_graph.py -q`
   - `.venv/bin/python scripts/regression.py --backend-only`
2. **Playwright 浏览器测试（仅连 `scripts/test_server.py` 隔离服务，分两层验收）**：
   - **独立 PR 阶段（后端一期尚未合入 `main` 时）**：
     - 用 Playwright `page.route` fixture 按 [plan-backend.md](./plan-backend.md) 第 2 节冻结契约模拟新接口，验证完整 A1–A6 交互与 UI 断言；
     - 同时对未升级的真实旧后端验证**诚实降级**（A1/A2 可推导降级正常；A5/A6 不显示假 `0`；A4 不伪造 `understood` 状态；5xx 显式报错）。
   - **后端合入后的集成复验阶段**：rebase 到包含后端一期的最新 `main`，去掉新接口 mock 对真实后端重跑完整 `study-book.spec.js` 与既有套件（UI 断言不区分数据来自适配层还是原生接口）。
   - 既有套件全绿：`ux-separation.spec.js`、`importer.spec.js`、`feedback.spec.js`、`p1-repairs.spec.js`、`reader.spec.js`；
   - 新增 `tests/browser/study-book.spec.js` 覆盖：
     - 5+1 书口标签一律横排，书页背景色与阅读页 `.page-leaf` 0 色差；
     - A1「在读」按书去重、排除读完与归档，切换左页预览与入阅 `≤ 1px` 衔接；
     - A2 三部互斥且各自从 `1.` 编号、4 列翻页无纵滚、960px 退化为 2 列；
     - A3 仅含摘录划线/笔记/书签；A4 仅含词语收藏、展示 `my_meaning`/`explanation` 与 `已掌握 / 待巩固 / 未反馈`、`A–Z` 在右页外侧；
     - A6 绘本隐藏 5 个成人书口标签，进入绘本阅读器产生心跳后返回 A6 显示今日共读时长，长按「家长」确认返回成人书房；
     - 插件关闭降级：`progress` 关闭时 A1 正常展示开篇摘录、`stats` 关闭时 A6 隐藏时长徽标、`theme` 关闭时隐藏台灯、`collections` 关闭时标签降灰且有开启引导；
     - **静止 0% CPU/GPU**：`#/` 与 `#/library` 静止 2 秒后 `running animations === 0` 且 1 秒内 `rAF === 0`。
3. **macOS WKWebView 实机验收**：
   - `python3 scripts/desktop/build.py --flavor diagnostic --refresh-app` 打包并启动隔离的 `dist/EasySink Diagnostic.app`（严禁触碰正式/预览书库），实测 `paper / sepia / night` 三纸色观感、翻页手感、长按家长退出与窄窗口排版。
