import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { resolve } from 'node:path'
import { viteStaticCopy } from 'vite-plugin-static-copy'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        // worker 要单独成文件（worker_threads 按路径加载），不并进 index.js
        input: {
          index: resolve('src/main/index.ts'),
          'ocr-worker': resolve('src/main/ocr-worker.ts'),
          'ft-worker': resolve('src/main/ft-worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()]
  },
  renderer: {
    base: './',
    resolve: {
      alias: { '@': resolve('src/renderer/src') }
    },
    plugins: [
      // pdf.js 的 CJK cmaps 和标准字体，离线随包分发（中文文献必备）。
      // 插件默认保留目录层级，会拷成 assets/cmaps/node_modules/pdfjs-dist/cmaps/…，pdf.js 找不到，要拍平成 assets/cmaps/<文件>
      viteStaticCopy({
        targets: [
          { src: '../../node_modules/pdfjs-dist/cmaps/*', dest: 'assets/cmaps', rename: { stripBase: true } },
          { src: '../../node_modules/pdfjs-dist/standard_fonts/*', dest: 'assets/standard_fonts', rename: { stripBase: true } }
        ]
      })
    ]
  }
})
