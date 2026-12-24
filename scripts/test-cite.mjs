/** 引文格式化的回归测试：GB/T 7714-2015、BibTeX（纯逻辑，不碰数据库）。
 *  用法：npm run test:cite */
import assert from 'node:assert/strict'
import { bibliography, bibtex, citeKey, gbt7714, gbtName, guessType, pubTypeOf, splitName } from '../src/main/cite.ts'

let n = 0
const eq = (a, b, label) => {
  assert.equal(a, b, label)
  n++
}

// ---- 作者
eq(splitName('Yuting Wang').family, 'Wang', '名在前姓在后：姓')
eq(splitName('Yuting Wang').given, 'Yuting', '名在前姓在后：名')
eq(splitName('Ludwig van Beethoven').family, 'van Beethoven', '介词跟姓走')
eq(splitName('Jean-Paul Smith').given, 'Jean-Paul', '连字符的名字')
eq(splitName('Smith, John').family, 'Smith', '姓在前带逗号')
eq(splitName('Smith, John').given, 'John', '姓在前带逗号：名')
eq(splitName('张三').family, '张三', '一个词的名字就是姓')
eq(gbtName('Yuting Wang'), 'Wang Y', '姓 + 名字首字母')
eq(gbtName('Jean-Paul Smith'), 'Smith J P', '缩写之间空一格，不留连字符')
eq(gbtName('J. B. Smith'), 'Smith J B', '已经带点的缩写')
eq(gbtName('Ludwig van Beethoven'), 'van Beethoven L', '介词')
eq(gbtName('Maria de la Cruz'), 'de la Cruz M', '两个介词')
eq(gbtName("John O'Brien"), "O'Brien J", '撇号')
eq(gbtName('张三'), '张三', '中文名原样')
eq(gbtName('张, 三'), '张三', 'Zotero 两字段的中文姓名连写')
eq(gbtName('IEEE'), 'IEEE', '机构名')
eq(gbtName('  王五  '), '王五', '去空格')

// ---- 期刊论文
const eng = {
  title: 'Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach.',
  authors: ['Yuting Wang', 'Feng Liu', 'Feng Xi', 'Bofei Wei', 'Jianguo Sun'],
  journal: 'Engineering',
  year: '2025',
  pub_date: '2025-03',
  volume: '46',
  issue: null,
  pages: '292-305',
  publisher: 'Elsevier',
  url: 'https://linkinghub.elsevier.com/retrieve/pii/S2095809924006787',
  doi: '10.1016/j.eng.2024.11.024',
  pub_type: 'journal'
}
eq(
  gbt7714(eng),
  'Wang Y, Liu F, Xi F, et al. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025, 46: 292-305.',
  '英文期刊论文：5 个作者列前 3 个加 et al；题名末尾的句点不重复；有网址但不是电子资源，不写'
)
eq(
  gbt7714({ ...eng, authors: eng.authors.slice(0, 3) }),
  'Wang Y, Liu F, Xi F. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025, 46: 292-305.',
  '正好 3 个作者不加 et al'
)
assert.ok(gbt7714({ ...eng, authors: eng.authors.slice(0, 4) }).startsWith('Wang Y, Liu F, Xi F, et al. Data driven'), '4 个作者就加 et al')
n++
eq(gbt7714({ ...eng, issue: '3' }), 'Wang Y, Liu F, Xi F, et al. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025, 46(3): 292-305.', '有期数')
eq(gbt7714({ ...eng, volume: null }), 'Wang Y, Liu F, Xi F, et al. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025: 292-305.', '没有卷')
eq(gbt7714({ ...eng, volume: null, issue: 'S1' }), 'Wang Y, Liu F, Xi F, et al. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025(S1): 292-305.', '没有卷只有期')
eq(gbt7714({ ...eng, pages: null, volume: null, issue: null, url: null }), 'Wang Y, Liu F, Xi F, et al. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025.', '只有年')
eq(gbt7714({ ...eng, pages: '112541' }), 'Wang Y, Liu F, Xi F, et al. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025, 46: 112541.', '文章号')
eq(gbt7714(eng, { number: 7 }), '[7] Wang Y, Liu F, Xi F, et al. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025, 46: 292-305.', '带序号')
eq(gbt7714({ ...eng, authors: [] }), 'Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025, 46: 292-305.', '没有作者')
eq(gbt7714({ ...eng, authors: ['et al.', 'Yuting Wang'] }), 'Wang Y. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025, 46: 292-305.', '作者里混进来的 et al. 不算')
eq(gbt7714({ ...eng, pub_type: null }), 'Wang Y, Liu F, Xi F, et al. Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach[J]. Engineering, 2025, 46: 292-305.', '没记文献类型：有期刊名就是期刊论文')
eq(pubTypeOf({ journal: null, pages: null, publisher: null, url: 'https://x.org/a', authors: [], title: 'T' }), 'webpage', '没记类型：有网址没页码当电子资源')
eq(guessType({ journal: null, pages: '1-2', publisher: null, url: 'https://x.org/a' }), 'other', '没记类型：有页码的不当电子资源')

// ---- 中文文献
const zh = {
  title: '基于CNN与Transformer的遥感图像军事目标识别研究',
  authors: ['党玉龙', '张三', '李四', '王五'],
  journal: '遥感学报',
  year: '2024',
  pub_date: '2024-05',
  volume: '28',
  issue: '3',
  pages: '17-24',
  publisher: null,
  url: null,
  doi: null,
  pub_type: 'journal'
}
eq(gbt7714(zh), '党玉龙, 张三, 李四, 等. 基于CNN与Transformer的遥感图像军事目标识别研究[J]. 遥感学报, 2024, 28(3): 17-24.', '中文文献用"等"')
eq(gbt7714({ ...zh, authors: zh.authors.slice(0, 2) }), '党玉龙, 张三. 基于CNN与Transformer的遥感图像军事目标识别研究[J]. 遥感学报, 2024, 28(3): 17-24.', '两个作者')

// ---- 其它类型
const pre = {
  title: 'DCLP: neural architecture predictor with curriculum contrastive learning',
  authors: ['Shenghe Zheng', 'Hongzhi Wang', 'Tianyu Mu', 'Wei X', 'Yi Y'],
  journal: null,
  year: '2023',
  pub_date: '2023-12-14',
  volume: null,
  issue: null,
  pages: null,
  publisher: null,
  url: 'http://arxiv.org/abs/2302.13020',
  doi: '10.48550/arxiv.2302.13020',
  pub_type: 'preprint'
}
eq(
  gbt7714(pre, { today: '2026-12-25' }),
  'Zheng S, Wang H, Mu T, et al. DCLP: neural architecture predictor with curriculum contrastive learning[A/OL]. (2023-12-14)[2026-12-25]. http://arxiv.org/abs/2302.13020.',
  'arXiv 预印本：电子资源，带发表日期和引用日期'
)
eq(
  gbt7714({ ...pre, pub_date: '2023', url: null }),
  'Zheng S, Wang H, Mu T, et al. DCLP: neural architecture predictor with curriculum contrastive learning[A]. 2023.',
  '预印本没有网址'
)
eq(
  gbt7714({ title: '一种方法', authors: ['张三'], journal: null, year: '2024', pub_date: null, volume: null, issue: null, pages: null, publisher: '南京农业大学', url: null, doi: null, pub_type: 'thesis' }),
  '张三. 一种方法[D]. 南京农业大学, 2024.',
  '学位论文'
)
eq(
  gbt7714({ title: 'A trackable method', authors: ['San Zhang'], journal: 'Proceedings of the IEEE CVPR', year: '2024', pub_date: null, volume: null, issue: null, pages: '1-10', publisher: 'IEEE', url: null, doi: null, pub_type: 'conference' }),
  'Zhang S. A trackable method[C]//Proceedings of the IEEE CVPR. IEEE, 2024: 1-10.',
  '会议论文'
)
eq(
  gbt7714({ title: 'Deep learning', authors: ['Ian Goodfellow', 'Yoshua Bengio', 'Aaron Courville'], journal: null, year: '2016', pub_date: null, volume: null, issue: null, pages: null, publisher: 'MIT Press', url: null, doi: null, pub_type: 'book' }),
  'Goodfellow I, Bengio Y, Courville A. Deep learning[M]. MIT Press, 2016.',
  '专著'
)
eq(
  gbt7714({ title: 'Why do we sleep?', authors: ['Someone'], journal: null, year: '2020', pub_date: null, volume: null, issue: null, pages: null, publisher: null, url: 'https://x.org', doi: null, pub_type: 'webpage' }, { today: '2026-12-25' }),
  'Someone. Why do we sleep?[EB/OL]. (2020)[2026-12-25]. https://x.org.',
  '网页：题名的问号保留；只知道年份时也写在括号里'
)

// ---- BibTeX
const key = citeKey(eng)
eq(key, 'wang2025data', '引用键')
eq(citeKey({ ...eng, authors: ['张三'], title: '一种 深度 学习 方法' }), 'paper2025untitled', '没有英文姓和英文词的引用键')
eq(
  bibtex(eng, key),
  [
    '@article{wang2025data,',
    '  author   = {Wang, Yuting and Liu, Feng and Xi, Feng and Wei, Bofei and Sun, Jianguo},',
    '  title    = {Data driven comprehensive performance evaluation of aeroengines: A network dynamic approach.},',
    '  journal  = {Engineering},',
    '  year     = {2025},',
    '  volume   = {46},',
    '  pages    = {292-305},',
    '  doi      = {10.1016/j.eng.2024.11.024},',
    '  url      = {https://linkinghub.elsevier.com/retrieve/pii/S2095809924006787}',
    '}'
  ].join('\n'),
  'BibTeX 条目'
)
assert.ok(bibtex(pre, 'k').startsWith('@misc{k,'), '预印本是 misc')
assert.ok(bibtex(pre, 'k').includes('  note     = {arXiv:2302.13020},'), '预印本带 arXiv 编号')
assert.ok(bibtex({ ...pre, pub_type: 'conference', journal: 'Proc. CVPR' }, 'k').includes('@inproceedings{k,'), '会议论文是 inproceedings')
assert.ok(bibtex({ ...pre, pub_type: 'thesis', publisher: 'MIT' }, 'k').includes('@phdthesis{k,'), '学位论文是 phdthesis')
assert.ok(bibtex({ ...pre, pub_type: 'thesis', publisher: 'MIT' }, 'k').includes('school   = {MIT}'), '学位论文的出版社写成 school')
n += 4
assert.ok(bibtex({ ...pre, title: 'A & B {100%} sure' }, 'k').includes('title    = {A \\& B \\{100\\%\\} sure},'), 'LaTeX 特殊字符转义')
n++
assert.ok(bibtex({ ...pre, title: 'C:\\path_100%' }, 'k').includes('title    = {C:\\textbackslash{}path\\_100\\%},'), '反斜杠只转义一次')
n++

// ---- 参考文献表
const list = [eng, zh]
assert.equal(bibliography(list, 'gbt7714').split('\n').length, 2, '两篇两行')
assert.ok(bibliography(list, 'gbt7714').startsWith('[1] Wang Y'), '多篇时编号')
assert.ok(bibliography(list, 'gbt7714').includes('\n[2] 党玉龙'), '第二篇的序号')
assert.ok(bibliography([zh], 'gbt7714').startsWith('党玉龙'), '只有一篇时不编号')
n += 4
const bib = bibliography([eng, { ...eng, title: eng.title }], 'bibtex')
assert.ok(bib.includes('@article{wang2025data,') && bib.includes('@article{wang2025dataa,'), '引用键重复时加后缀 a、b……')
n++

console.log(`引文：全部通过，${n} 条断言`)
