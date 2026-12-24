# PaperLite

轻量文献阅读器 —— 自研实现（Electron + Vite + pdf.js + better-sqlite3），功能对标商业文献阅读工具，代码与资产全部原创，仅使用开源组件。与任何商业产品无关联。

## 功能

- PDF 导入（多选、SHA-256 去重、拷贝入库），**把 PDF 文件拖进窗口即可导入**
- 书架：每篇论文是一张卡片（首页缩略图、标题、中文标题、期刊与年份、阅读进度线）；
  **分类**（一篇可属多个分类，左侧栏筛选）；搜索可按标题、中文标题、期刊、作者、关键词
- **论文信息**：导入后自动联网查 DOI、期刊、年份、作者、开放获取、被引次数、关键词（Crossref、OpenAlex）；
  鼠标停在卡片上出一张简介卡，逐项列出这些信息和 AI 写的中文简介
- **期刊分区与影响因子**：不用登录、不用密钥。导入论文后拿期刊的 ISSN 去
  [LetPub](https://www.letpub.com.cn) 的公开页面查，简介卡上显示中科院分区、新锐期刊分区（各带大类、
  小类、是否 Top 期刊）、影响因子、五年影响因子、CiteScore、h 指数、自引率、年文章数、收录类型（SCIE 等）、
  Scopus 分区、是否在预警名单里。JCR 分区（Q1–Q4）、精确的影响因子和 CCF 等级要另外导入数据文件，见"模型与接口设置"
- 阅读器（原版模式）：pdf.js 渲染、翻页（按钮/键盘）、缩放（按钮/Ctrl+滚轮）、适应宽度
- **重排引擎（排版模式）**：PDF 固定版面 → 流式排版文章视图
  - 文本抽取 → 行重建（基线聚类 + 栏间距水平切分）→ 双栏检测与阅读顺序 →
    段落合并（段距/缩进/字号变化）→ 标题识别（字号阈值）→ 页眉页脚/页码过滤 → 连字符合并
  - 字号调节（A−/A＋）、页码分隔标记、滚动自动同步页码与进度
  - **扫描件文字识别**：整页是一张图的 PDF（含"图上盖一层隐形 OCR 文字"的旧期刊扫描件）
    打开时自动做文字识别，排版建立在识别结果上，见下文"扫描件文字识别"
- **与 AI 讨论论文**：阅读器右侧的讨论面板，回答以论文正文为准；对话按论文保存；
  在正文里选中一段文字点「问 AI」可以就那一段提问
- **用量统计**：书架顶栏的「用量统计」。每次调用大模型都记一笔——次数、输入 / 输出 / 缓存命中的 tokens
  （取接口自己报的数）、成败；按今天、近 7 天、近 30 天、全部汇总，有每天的趋势和按用途（段落翻译、
  标题翻译、简介、AI 讨论、公式识别……）、按模型的明细。填上单价后还能估算费用。数据只存在本机
- **下载论文**：书架顶栏的「下载论文」。粘贴 DOI、标题或链接（一行一篇），认出是哪篇之后经学校 VPN 从
  Springer / IEEE Xplore / ScienceDirect 下载全文并导入书架；有 arXiv 开放获取副本的先走公网。已经在书架上、
  或者下载系统以前下过的，直接导入、不重复下载。每周自动下载、日报下载的论文也能在这里一键导入。
  需要本机那套「论文下载」系统，见"论文下载"
- 阅读进度记忆（双模式共用，重开自动定位）
- 移出书架（本地文件放进回收目录，反悔时可以找回）

## 界面与阅读体验（对标商业阅读器）

- **三主题**：深色 / 浅色 / 护眼暖纸，紫罗兰主色
- **阅读设置**（自动保存）：随包字体 EB Garamond / Linux Libertine / Lato / Open Sans，
  或系统字体（Georgia / Cambria / 宋体）；字号 13–28、行高 1.3–2.2
- **译文双模**：点线下划线（学术风）/ 色块
- **引用跳转**：正文 `[n]` 可点击跳到参考文献；点参考文献条目反向高亮正文中所有同号引用
- **笔记侧栏**：全部 / 批注 / 高亮三档 + 黄绿蓝颜色筛选，点条目定位、✎ 编辑、✕ 删除
- **图表灯箱**：公式 / 表格 / 插图点击放大，再点切原始像素
- 随包字体许可见 `docs/fonts-LICENSE.md`

## 模型与接口设置

书架右上角的「模型设置」里配置，都存在本机的 `settings.json`，界面里读不到已保存的密钥。

- **AI 助手**：讨论、简介、中文标题用的模型。内置智谱 GLM、DeepSeek、Kimi、OpenAI 四家的预设
  （选了厂商自动填接口地址和一个常用模型，填上 API Key 即可），其它 OpenAI 兼容的服务选「其它」。
  「讨论与简介」和「标题翻译」可以各选一套模型。可以取模型的可用列表、测试连接。
  请求走 OpenAI 兼容的 `/chat/completions`，流式输出；智谱、DeepSeek、Kimi 的思考强度默认调到最低档。
- **段落翻译**：阅读器里「译」按钮的配置，和 AI 助手互不影响（Anthropic 兼容接口）。
- **用量统计**：顶栏的「用量统计」窗口。数字来自接口返回的用量，不自己估算；失败的调用也计一次。
  要看费用的话，在窗口里的「单价」一栏按模型填输入、缓存命中、输出的单价（元 / 百万 tokens），
  应用不预设价格——各家会调价，以官网现价为准。
- **期刊数据**：分区、影响因子、收录情况自动查，不需要配置——拿期刊的 ISSN 去 LetPub 的公开页面看
  （不登录；两次请求至少隔 5 秒；按期刊缓存 30 天）。LetPub 要登录才给的两样——JCR 分区和精确的影响因子——
  不去取，改为导入数据文件补上：在 [ShowJCR](https://github.com/hitfyd/ShowJCR) 仓库的
  「中科院分区表及JCR原始数据文件」目录里下载 CSV（`JCR20xx`、`FQBJCR20xx`、`XR20xx`、`CCF20xx` 等），
  在「期刊数据」里点「导入数据文件…」。导入后简介卡上多出 JCR 各学科的分区与排名、精确的影响因子和 CCF 等级。
  这些数据文件是 Clarivate、中科院等机构的专有数据，不随应用分发，只存在你自己的数据库里。
- **论文信息查询**（可选）：[EasyScholar 开放接口](https://www.easyscholar.cc/console/user/open) 的密钥
  （免费申请）填进来会多一项 JCR 分区和 EI、北大核心这些标记。OpenAlex 的密钥也是可选的，
  不填时它与同一网络的人共用一份很小的每日额度，用完了只是少一路补充，不影响其它信息。

哪些内容会发到哪里：

| 内容 | 去向 |
|---|---|
| PDF 里的 DOI、首页标题 | Crossref、OpenAlex（查出版信息） |
| 期刊的 ISSN | LetPub（查分区、影响因子、收录情况） |
| 下载论文时粘贴的 DOI、标题 | OpenAlex、Crossref（认出是哪篇、有没有开放获取副本） |
| 期刊名 | EasyScholar（仅在配了它的密钥时） |
| 论文标题 | 所配的模型（翻译中文标题） |
| 摘要，没有摘要时是论文开头约 5000 字 | 所配的模型（写简介） |
| 提问，以及论文的标题、摘要、各级小标题和正文（图表只带题注，参考文献不带，约 6 万字封顶） | 所选的模型（讨论） |

没配模型时，出版信息照常查询，只是没有中文标题、简介和讨论。

## 论文下载

下载靠本机那套「论文下载」系统（`Desktop\论文下载\` 里的 `downloader.py`，Python + Playwright，登录学校 VPN 的
网页代理去三家出版社取 PDF）。PaperLite 不重写它，只经一个桥接脚本（`resources/paper-download/pl_bridge.py`）
调用它：VPN 账号密码从头到尾只在那个系统自己的 `config.json` 里，PaperLite 不保存、也读不到。

- **怎么用**：顶栏「下载论文」→ 粘贴 DOI、标题或链接，一行一篇 →「识别」。每篇会标出来源（Springer / IEEE /
  ScienceDirect / 其它）、是不是开放获取，以及：已在书架、下载目录里已有（直接导入）、还是需要下载。
  勾选后点「下载并导入」。下到的文件落在 `论文下载\downloads\PaperLite\`，同样登记进它的 `history.json`。
- **导入已下载的**：另一个页签列出下载系统最近 60 天下过的论文，按文件内容比对书架，没导入的勾选后一键导入。
- **设置**：窗口底部的「下载设置」里填系统目录和 Python（默认是桌面的「论文下载」和 `C:\Python313\python.exe`，
  找不到时可以改）。
- **沿用它摸索出来的规矩**：一批论文只登录一次 VPN，逐篇下载，篇与篇之间隔 4–9 秒；它的另一个任务（周一的每周下载、
  每天的日报）正在跑时不开始——同一个账号只能有一个会话；每天 04:00–07:30、周一 09:00–11:00 这两个自动任务的
  时段里会提醒，要点两下才开始。ScienceDirect 的 PDF 时而被 Cloudflare 拦住，这时只能拿到摘要（有 arXiv 副本的
  走 arXiv）；Wiley 等不支持。
- 这项功能只对装了那套系统的这台机器有意义；没装时窗口里会说明缺什么。

## 扫描件文字识别

适用两类 PDF：整页一张图、上面盖着一层隐形 OCR 文字的（知网、万方下载的老期刊常见——那层
文字的英文常是错的，"fault" 读成 "falllt"），以及干脆没有文字层的纯扫描件。

- **怎么触发**：打开文献时逐页看构成，整份里 ≥60% 的页是"一张图盖住页面"才算扫描件，
  其中文字隐形或没有文字的页才做识别。正常的矢量 PDF 不会被卷进来。
- **识别什么**：在页面图上自己做检测（找出每行文字）和识别两步，PDF 自带的那层文字不用
  ——它的行框也常是偏的。竖排、斜排的文字不识别。识别结果按"PDF 的 SHA-256 + 模型版本 +
  页码"存进本地库，同一篇再打开不用重做。
- **模型**（PaddleOCR 的 PP-OCR，Apache-2.0，RapidOCR 转成的 ONNX）：检测
  `ch_PP-OCRv5_det_mobile`（4.8MB）+ 识别 `PP-OCRv6_rec_small`（21MB，中、英、日等
  50 种文字一个模型，中英混排不用切语言）。文件在 `resources/ocr/`；仓库里只放了字典
  （74KB），两个 `.onnx` 不入库，第一次用到时从 ModelScope 下载到
  `%APPDATA%/paperlite/ocr-models/`（校验 SHA-256）。也可以自己放一份到 `resources/ocr/`。
  来源与校验和见 `resources/ocr/README.md`。
- **耗时**：在后台线程里跑，不卡界面，加载提示上有进度。300dpi 的 A4 页约 2 秒
  （检测 0.3 秒 + 识别，每行约 15 毫秒；8 线程），一篇 15 页的论文第一次打开约 30 秒，
  之后走缓存。一份 PDF 最多识别前 80 页。
- **依赖**：`onnxruntime-node`（MIT）。npm 包装了所有平台的原生库，安装后约 300MB，
  Windows x64 实际用到的只有其中 32MB（`onnxruntime.dll` + `onnxruntime_binding.node`）。

## 测试

```bash
npm run fixtures     # 重新生成双栏测试 PDF（纯 Python，无依赖）
npm run test:reflow  # Node 24 原生跑 TS 引擎：8 项断言（栏序/段落/页眉过滤/连字符…）
```

## 许可

本项目代码 MIT；依赖的开源组件含不同许可：pdf.js（Apache-2.0）、better-sqlite3（MIT）、onnxruntime-node（MIT）、PaddleOCR 的 PP-OCR 识别模型（Apache-2.0）、**MuPDF（AGPL-3.0）**——用于重排文本层提取，个人使用与开源分发无碍，若闭源商业分发需遵守 AGPL 条款或购买 Artifex 商业许可。

## 架构

```
src/
├─ main/        主进程：窗口、better-sqlite3、IPC、paperlite:// 自定义协议（PDF/缩略图安全分发）
│                ocr-worker：扫描件文字识别的后台线程（ocr-core 预处理/后处理，ocr-pdf 判页与渲染）
│                meta：认 DOI 和标题、查 Crossref / OpenAlex / EasyScholar、后台排队做标题翻译和简介
│                net：带硬超时的联网请求（直连不通再走系统代理）
│                journal：按 ISSN 查 LetPub 的公开页面（排队限速、按期刊缓存）；letpub-parse：解析搜索页和详情页
│                jcr-files / journal-merge / journal-import：解析导入的数据文件（JCR、分区表、CCF）、与 LetPub 的数据合并
│                llm：段落翻译、公式识别、图表解释（Anthropic 兼容）；usage：大模型用量统计，每次调用记一行
│                fetcher：论文下载与导入——认出 DOI / 标题 / 链接，经 resources/paper-download/pl_bridge.py
│                  调用「论文下载」系统（fetch-parse：输入解析等纯逻辑）
│                ai：OpenAI 兼容的大模型客户端（流式输出）；chat：讨论记录的存取与流式转发
│                ai-settings：模型配置与密钥的读写（密钥只在主进程）；shelf：书架、分类、元数据的读写
├─ preload/     contextBridge 单一出口 window.paperlite
├─ renderer/    Vite + 原生 TS：书架 + pdf.js 阅读器（含 CJK cmaps 离线分发）
│                shelf-view（卡片、分类栏、悬停简介卡、拖入导入）、chat-panel（与 AI 讨论的侧栏）、
│                markdown（AI 回复的 Markdown 渲染，公式走 KaTeX）、ai-settings-view（模型设置窗口）、
│                usage-view（用量统计窗口）、fetch-view（下载论文窗口）
└─ shared/      跨进程类型
```

## 开发

```bash
npm install
npm run dev        # 开发模式（热更新）
npm run typecheck  # 类型检查
npm run smoke      # 构建后冒烟启动（2 秒自退，验证原生模块/窗口/DB）
```

## 打包成 exe

```bash
npm run dist
```

产出 `dist/win-unpacked/`，双击里面的 `PaperLite.exe` 就能用，不用安装。整个文件夹要一起挪动
（exe 依赖同目录的 DLL 和 `resources/`），要放桌面的话给它建个快捷方式。数据仍在
`%APPDATA%/paperlite/`，和 `npm start` 启动的是同一个库。

配置在 `electron-builder.config.js`：

- 只带构建产物 `out/`、识别模型和主进程用到的三个运行时包，共约 405MB（其中 Electron 运行时占 318MB）。
- npm 包里带的是全平台的原生库，只保留当前平台的；只用 CPU 推理，不带 DirectML。
- 不打成 asar：识别线程里的 onnxruntime 是原生库，读不了 asar 包里的文件。
- Electron 运行时直接用 `node_modules` 里那份（和 `npm start` 是同一份），打包时不用再下载。
- 没有配置图标和代码签名，exe 用的是 Electron 默认图标。

## 数据位置

`%APPDATA%/paperlite/`：`paperlite.db`（SQLite）、`library/`（PDF 文件，按 sha256 命名）、`thumbs/`（首页缩略图）、`ocr-models/`（自动下载的识别模型，如果 `resources/ocr/` 里没有）、`settings.json`（模型配置和密钥、各模型单价、「论文下载」系统的目录和 Python）、`trash/`（移出书架的 PDF 放在这里）。

`paperlite.db` 里按论文存的有：识别结果 `ocr_pages`（按 PDF 的 SHA-256 索引）、出版信息与简介 `paper_meta`、分类 `categories` / `reading_categories`、讨论记录 `chats` / `chat_messages`，以及高亮 `highlights`。移出书架时这些跟着删除；`ocr_pages` 和段落译文 `translations` 按内容索引，保留下来下次还能用。另外几张表不跟着论文删除：`journal_cache`（从 LetPub 查到的分区和指标，按 ISSN）、`journal_rows`（导入的数据文件）和 `llm_usage`（大模型用量，每次调用一行；在用量统计窗口里可以清空）。

## 路线图

- [x] Phase 1 阅读器骨架
- [x] Phase 2 重排引擎（自研：pdf.js 文本抽取 + 栏/段落重建）
- [x] Phase 3 标注与笔记
- [x] Phase 4 AI 研读（段落翻译、与 AI 讨论论文、论文简介与中文标题）
- [ ] Phase 5 文献元数据（已接 Crossref / OpenAlex / EasyScholar / LetPub，可导入 JCR 与分区表数据文件；arXiv、Zotero 未做）
- [ ] Phase 6 账号与同步后端
