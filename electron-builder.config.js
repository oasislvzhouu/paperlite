/**
 * electron-builder 配置：`npm run dist` 产出解压即用的目录（Windows 上是 dist/win-unpacked/，
 * 双击里面的 PaperLite.exe 即可，不用装）。
 *
 * 只带运行真正用到的文件：构建产物 out/、识别模型、主进程的三个运行时依赖包。
 */
const { join } = require('node:path')

const platform = process.platform
const arch = process.arch

// npm 包里带的是全平台的原生库（onnxruntime-node 一项就有 295MB），只留当前平台的
const ORT_TARGETS = []
for (const p of ['win32', 'darwin', 'linux'])
  for (const a of ['x64', 'arm64', 'ia32']) if (p !== platform || a !== arch) ORT_TARGETS.push(`!node_modules/onnxruntime-node/bin/napi-v6/${p}/${a}/**/*`)

const SQLITE_TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'linuxmusl-arm64', 'linuxmusl-x64', 'win32-arm64', 'win32-x64']
const SQLITE_CURRENT = `${platform}-${arch}`

module.exports = {
  appId: 'io.github.oasislvzhouu.paperlite',
  productName: 'PaperLite',
  directories: { output: 'dist' },

  // 识别线程里的 onnxruntime 是原生库，读不了 asar 包里的文件；模型文件也是交给它去读的
  asar: false,
  // better-sqlite3 用的是 npm 包里自带的预编译文件（N-API 接口，与 Electron 版本无关），不必重新编译
  npmRebuild: false,
  // 直接用 node_modules 里那份 Electron 运行时（和 npm start 用的是同一份），不用再下载
  electronDist: join(__dirname, 'node_modules', 'electron', 'dist'),

  files: [
    'out/**/*',
    'package.json',
    // 识别模型（含来源与许可见 README）：ocr.ts 到 <应用目录>/resources/ocr 找
    'resources/ocr/**/*',
    // 调用「论文下载」系统的桥接脚本（见 src/main/fetcher.ts）
    'resources/paper-download/**/*',
    // 渲染层用到的 pdf.js、KaTeX 已经打进 out/renderer，不重复带；
    // @napi-rs/canvas 是 pdf.js 在 Node 里渲染才用的（浏览器里用不到），也不用带
    '!node_modules/pdfjs-dist{,/**/*}',
    '!node_modules/katex{,/**/*}',
    '!node_modules/@napi-rs/**/*',
    ...ORT_TARGETS,
    // 只用 CPU 推理，用不到 DirectML（它的两个 DLL 有 36MB）
    '!node_modules/onnxruntime-node/bin/**/{DirectML,dxcompiler}.dll',
    ...SQLITE_TARGETS.filter((t) => t !== SQLITE_CURRENT).map((t) => `!node_modules/better-sqlite3/prebuilds/${t}.node`),
    // 从源码编译才用得到的目录
    '!node_modules/better-sqlite3/{deps,build}/**/*',
    '!node_modules/mupdf/dist/*.br',
  ],
}
