# Wise Reader

面向中文读者的本地英文阅读应用，提供 Web 阅读器和 macOS 客户端。中文解释贴近正文，阅读偏好与笔记自动保存；19 个扩展可以逐个开关。

当前产品基线：**V1 · `v1.0.0`（2026-10-10）**。使用 FastAPI / SQLite / 本地词典，前端为可拆卸 ES modules，macOS 客户端复用阅读核心。该标签冻结本次已体验的源码；包内历史版本号暂保持不变，以对应已安装并走查的客户端。

版本范围、证据摘要及已知限制见 [V1 版本记录](docs/archive/releases/v1.0.0.json)。本次为当前 Mac 上的个人使用基线；签名公证、干净机器分发和完整设备覆盖尚未验收。已同意后续处理高负载下个别慢帧、学术译文的术语与限定范围问题，保留原始失败记录。

## 启动

```bash
uv sync --extra dev
# 缺少词库时运行：python3 scripts/fetch_lexicon.py
python3 scripts/web.py start
python3 scripts/web.py status
```

打开 [本机阅读空间](http://127.0.0.1:8766/)。点击「体验一篇示例」可直接开始，不强制登录或测词汇量。

```bash
python3 scripts/web.py restart
python3 scripts/web.py stop
```

日志：`.runtime/web.log`。关闭终端后服务继续运行；电脑重启后需要重新启动。

## 能力与边界

EPUB/PDF/TXT/Markdown 导入、章节目录、沉浸阅读、笔记、书签、续读、译文、导出、朗读、主题、排版、搜索、统计、快捷键、本机访问锁。

PDF 从同一个「添加阅读」入口导入，原件登记后即保存在书架，不依赖点击开始阅读。阅读版沿用现有 Reader，按已完成的原页范围逐步开放，提供查词、选区译文、语法、发音和阅读记录。选区菜单及「更多 → PDF 处理」可核对原版；图表、公式或无法可靠重排的区域保留原图，也可记笔记和加书签。处理面板可暂停、继续、取消或重新识别指定原页；回收站可恢复同一书籍。关闭 PDF 处理保留已有原件、阅读版与记录。

PDF 转换运行在独立环境，轻量依赖见 `requirements-pdf-lab.txt`；可按实际就绪状态选择本机提取/OCR、原式优先或自有 Omarchy 服务。`.venv-pdf-lab/bin/python scripts/pdf_lab_convert.py --capabilities` 可核对 Web 开发环境能力，客户端运行时准备见 [桌面说明](desktop/README.md)。普通导入不调用付费服务；外部图像增强由用户明确选择页或区域后发起，保留有效缓存、重放资料、额度与结果未知状态。公式先保留原式，主动识别时才运行对应模型。转换完成不代表复杂版面、公式或任意扫描件已校对。

AI 是可选的：基础词注来自本地词典；点词后主动请求上下文，或选句后翻译、分析语法。页脚的「整本翻译」默认关闭；开启后使用已配置的文本 AI 按完整自然段预译当前页和后两页，读到缓存末页再补一批。等待时仍可读原文，并能看到本页已完成多少段和正在处理的批次大小。成功的段落会保存在本机；失败段落会显示原因，可单独重试，结果未知的请求不会自动重发。仍可单独翻译选区。进入「AI 与语音」配置已有 Chat Completions 兼容服务，凭据只保存在本机服务端，不回填页面。

分页使用原文字符锚点，与页码分离。改变字号、密度、窗口和译文栏宽后重新分页；笔记、书签和续读仍对应原文。EPUB 保留主要文本结构与章节，不提供原书高保真分页、图片原件、脚注或 DRM 解锁。

发音优先使用这台 Mac 已安装的英文音色，浏览器本机语音是离线备选；远程自然语音必须明确选用。单词浮层有词典音标；段落/选区就地播放与停止，不弹出播放器。尚未安装或验证额外的神经 TTS 模型，因此不承诺当前系统音色已经达到有声书音质。

「阅读痕迹」汇总整本书各章节的笔记、书签、译文与查阅记录。AI 回顾只整理用户勾选的痕迹，保留可编辑草稿，确认后保存；原始记录不被改写。旧版手工整章译文保留在数据库，旧整章/整书生成入口已停用。账号仍是本机访问锁，没有云端账户或多用户隔离。

首页「体验长难句」打开你提供的神学原句及两段补充示例；只有你点击时才加入书架。该示例没有预设 AI 答案，生成使用你配置的模型。

## 验证

```bash
npm run test:regression                  # pytest + Node 单元测试 + 核心阅读循环 Playwright 回归
.venv/bin/python scripts/regression.py --backend-only  # 仅跑后端与静态模块检查（约 10 秒）
```

日常开发与重构前优先运行 `.venv/bin/python scripts/regression.py --backend-only` 或 `npm run test:regression`（自动使用本地已安装的 Chrome 或 Playwright Chromium）。完整 E2E 归档入口 `.venv/bin/python scripts/e2e_acceptance.py` 保留作按需全量验收（输出至 `.runtime/acceptance/<时间>/`）；AI 验收流程使用 18768 本地模拟供应商，不证明真实模型质量或计费。

PDF 浏览器用例需要本地数字 PDF 运行时：`.venv/bin/python -m venv .venv-pdf-lab && .venv-pdf-lab/bin/python -m pip install -r requirements-pdf-lab.txt`。只跑非 PDF 浏览器用例时，显式设置 `WR_E2E_SKIP_PDF=1`；回归摘要会显示浏览器跳过数。`--backend-only` 不运行浏览器用例。

浏览器测试使用 18767 上的独立临时库，不污染个人内容。生产前端不需要 npm 构建；npm 仅用于格式化和浏览器验收。

## 文档

- [工程开发与协作规范](AGENTS.md)
- [领域词汇表](GLOSSARY.md)
- [架构决策记录（ADR）](docs/adr/)
- [macOS 客户端运行与构建](desktop/README.md)
- [历史规格、路线图、交接与验收归档](docs/archive/)

数据保存在 `data/user.db`，词典与用户库分离；PDF 原件和转换资料默认在 `data/user-pdf/`。功能开关不删除保留资料。升级前备份在 `data/backups/`；本轮比较基线为 `69f0fd0`。不要向 Git 提交数据库、原件、模型、日志或 API key。
