# 扫描件文字识别用的模型

PaddleOCR 的 PP-OCR 模型，由 RapidOCR 转成 ONNX。模型许可以 PaddleOCR 为准（Apache-2.0）。

| 文件 | 作用 | 大小 | SHA-256 |
|---|---|---|---|
| `ch_PP-OCRv5_det_mobile.onnx` | 检测：整页图 → 每行文字的框 | 4,819,576 | `4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae` |
| `PP-OCRv6_rec_small.onnx` | 识别：一行图 → 文字 | 21,234,383 | `6f327246b50388f3c176ae304bd95767ea6dc0c9ae92153ef8cbe210b3c14884` |
| `ppocrv6_dict.txt` | 识别模型的字符表 | 74,947 | `b5f2bfe2bdd9448429e3e82b51c789775d9b42f2403d082b00662eb77e401c5d` |

两个 `.onnx` 没有入库（`.gitignore` 里排除了 `resources/ocr/*.onnx`）。应用启动后第一次用到
识别时，如果这个目录和 `%APPDATA%/paperlite/ocr-models/` 里都没有校验和相符的文件，会按
下面的顺序下载，校验 SHA-256 后放到 `ocr-models/`：

- ModelScope（国内直连可用）：
  - `https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/master/onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx`
  - `https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/master/onnx/PP-OCRv6/rec/PP-OCRv6_rec_small.onnx`
  - `https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/master/paddle/PP-OCRv6/rec/PP-OCRv6_rec_small/ppocrv6_dict.txt`
- 备选：HuggingFace `SWHL/RapidOCR`、GitHub 上 PaddleOCR 仓库的 `ppocr/utils/dict/`。

下载不到时识别整体不启用，阅读器退回 PDF 自带的文字层。想离线可用，把三个文件按上表的名字
放进本目录即可。

## 为什么是这两个模型

在中英混排的中文期刊扫描件上试过三个识别模型（同一篇 15 页的论文，拿 Scholaread 的
转换结果当标准答案，逐段比对段落边界）：

| 识别模型 | 我方缺失的正文片段 | 与标准答案边界一致 | 全篇耗时 |
|---|---|---|---|
| PP-OCRv5 mobile（16.6MB） | 12.3% | 49 / 139 | 31.6 s |
| PP-OCRv6 small（21MB） | 12.1% | 51 / 139 | 28.9 s |
| PP-OCRv6 tiny（4.5MB） | 13.1% | 44 / 139 | 14.4 s |

v6 small 最准，速度和 v5 mobile 相当；v6 tiny 快一倍，但黑体标题、上标人名这类容易掉字。
Tesseract 按公开评测在中文上明显落后于 PP-OCR，没有实测。
