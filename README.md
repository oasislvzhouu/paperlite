# PaperLite

轻量文献阅读器 —— 自研实现（Electron + Vite + pdf.js + better-sqlite3），功能对标商业文献阅读工具，代码与资产全部原创，仅使用开源组件。与任何商业产品无关联。

## 功能（Phase 1 + 2）

- PDF 导入（多选、SHA-256 去重、拷贝入库）
- 书架：缩略图（首页自动生成）、标题搜索、页数/大小/阅读进度展示
- 阅读器（原版模式）：pdf.js 渲染、翻页（按钮/键盘）、缩放（按钮/Ctrl+滚轮）、适应宽度
- **重排引擎（排版模式）**：PDF 固定版面 → 流式排版文章视图
  - 文本抽取 → 行重建（基线聚类 + 栏间距水平切分）→ 双栏检测与阅读顺序 →
    段落合并（段距/缩进/字号变化）→ 标题识别（字号阈值）→ 页眉页脚/页码过滤 → 连字符合并
  - 字号调节（A−/A＋）、页码分隔标记、滚动自动同步页码与进度
  - **扫描件文字识别**：整页是一张图的 PDF（含"图上盖一层隐形 OCR 文字"的旧期刊扫描件）
    打开时自动做文字识别，排版建立在识别结果上，见下文"扫描件文字识别"
- 阅读进度记忆（双模式共用，重开自动定位）
- 移出书架（含本地文件清理）

## 界面与阅读体验（对标商业阅读器）

- **三主题**：深色 / 浅色 / 护眼暖纸，紫罗兰主色
- **阅读设置**（自动保存）：随包字体 EB Garamond / Linux Libertine / Lato / Open Sans，
  或系统字体（Georgia / Cambria / 宋体）；字号 13–28、行高 1.3–2.2
- **译文双模**：点线下划线（学术风）/ 色块
- **引用跳转**：正文 `[n]` 可点击跳到参考文献；点参考文献条目反向高亮正文中所有同号引用
- **笔记侧栏**：全部 / 批注 / 高亮三档 + 黄绿蓝颜色筛选，点条目定位、✎ 编辑、✕ 删除
- **图表灯箱**：公式 / 表格 / 插图点击放大，再点切原始像素
- 随包字体许可见 `docs/fonts-LICENSE.md`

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
├─ preload/     contextBridge 单一出口 window.paperlite
├─ renderer/    Vite + 原生 TS：书架 + pdf.js 阅读器（含 CJK cmaps 离线分发）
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

`%APPDATA%/paperlite/`：`paperlite.db`（SQLite）、`library/`（PDF 文件，按 sha256 命名）、`thumbs/`（首页缩略图）、`ocr-models/`（自动下载的识别模型，如果 `resources/ocr/` 里没有）。识别结果在 `paperlite.db` 的 `ocr_pages` 表里，按 PDF 的 SHA-256 索引，移出书架后可以随时清掉。

## 路线图

- [x] Phase 1 阅读器骨架
- [x] Phase 2 重排引擎（自研：pdf.js 文本抽取 + 栏/段落重建）
- [ ] Phase 3 标注与笔记
- [ ] Phase 4 AI 研读（LLM API）
- [ ] Phase 5 文献元数据（Crossref/arXiv）+ Zotero
- [ ] Phase 6 账号与同步后端
