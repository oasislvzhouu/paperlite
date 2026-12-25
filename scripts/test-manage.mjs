/** 文献管理相关的纯逻辑断言：查重规则、全文分词、参考文献解析（不依赖 Electron）。
 *  用法：npm run test:manage */
import assert from 'node:assert/strict'
import { findDuplicateGroups, firstAuthorKey, normDoi, normTitle, titleSim } from '../src/main/dup-core.ts'
import { buildMatch, queryTerms, tokenize } from '../src/main/ft-core.ts'
import { extractDoi, guessRefTitle } from '../src/main/refs-core.ts'

let n = 0
const eq = (a, b, label) => {
  assert.deepEqual(a, b, label)
  n++
}

// ---- 查重：规范化
eq(normTitle('Data Driven: A Network Approach!'), 'datadrivenanetworkapproach', '标题规范化：去标点空白、转小写')
eq(normTitle('Über die Grundlagen — 轴承 故障 诊断'), 'uberdiegrundlagen轴承故障诊断', '标题规范化：去变音符号，保留汉字')
eq(normDoi('https://doi.org/10.1016/J.ENG.2024.11.024'), '10.1016/j.eng.2024.11.024', 'DOI 规范化：去前缀、转小写')
eq(normDoi('doi: 10.1000/xyz'), '10.1000/xyz', 'DOI 规范化：doi: 前缀')
eq(normDoi('not a doi'), '', '不是 DOI')
eq(firstAuthorKey(['Yuting Wang', 'Feng Liu']), 'wang', '第一作者姓（西文）')
eq(firstAuthorKey(['Ludwig van Beethoven']), 'beethoven', '第一作者姓：取最后一段')
eq(firstAuthorKey(['张保山', '张琳']), '张保', '第一作者姓（中文取前两字）')
eq(firstAuthorKey([]), '', '没有作者')
eq(titleSim('Deep learning for bearing fault diagnosis', 'Deep learning for bearing fault diagnosis'), 1, '一模一样的标题')
assert.ok(titleSim('A novel method for bearing fault diagnosis', 'A novel approach for bearing fault diagnosis') > 0.7, '很像的标题')
assert.ok(titleSim('Bearing fault diagnosis', 'Remaining useful life prediction') < 0.2, '不相干的标题')
n += 2

// ---- 查重：分组
const item = (id, title, doi = null, year = '2025', authors = []) => ({ id, title, doi, year, authors })
{
  // DOI 相同：就算标题写得不一样也是一组
  const g = findDuplicateGroups([
    item(1, 'A self-data-driven approach for online RUL prediction', '10.1016/j.ymssp.2025.112541'),
    item(2, 'Self data driven approach for online RUL prediction', 'https://doi.org/10.1016/J.YMSSP.2025.112541'),
    item(3, 'Something else entirely different here', null)
  ])
  eq(g, [[1, 2]], 'DOI 相同归一组')
}
{
  // 规范化标题相同（大小写/标点不同）
  const g = findDuplicateGroups([
    item(1, 'Mamba: Linear-Time Sequence Modeling with Selective State Spaces'),
    item(2, 'MAMBA linear time sequence modeling with selective state spaces'),
    item(3, 'Deep learning for bearing fault diagnosis')
  ])
  eq(g, [[1, 2]], '标题相同归一组')
}
{
  // 标题很像 + 第一作者相同 + 年份差 ≤ 1 → 同一篇（预印本和正式版）
  const g = findDuplicateGroups([
    item(1, 'A novel multiscale residual active deep Q-learning network for intelligent bearing fault diagnosis with small training data', null, '2024', ['Yuting Wang', 'Feng Liu']),
    item(2, 'A novel multiscale residual active deep Q-learning network for intelligent bearing fault diagnosis with small training samples', null, '2025', ['Yuting Wang', 'Bofei Wei']),
    item(3, 'A novel multiscale residual active deep Q-learning network for intelligent bearing fault diagnosis with limited training samples', null, '2020', ['Yuting Wang'])
  ])
  eq(g, [[1, 2]], '很像的标题：第一作者相同、年份差 ≤ 1 才算；年份差 4 年不算')
}
{
  // 很像（但不完全一样）的标题、第一作者不同：不算
  const g = findDuplicateGroups([
    item(1, 'A novel multiscale residual active deep Q-learning network for intelligent bearing fault diagnosis with small training data', null, '2025', ['Yuting Wang']),
    item(2, 'A novel multiscale residual active deep Q-learning network for intelligent bearing fault diagnosis with small training sets', null, '2025', ['Feng Liu'])
  ])
  eq(g, [], '很像但第一作者不同：不是一组（宁可漏报）')
}
{
  // 太短的标题不参与比对
  const g = findDuplicateGroups([item(1, 'Big Data'), item(2, 'Big Data')])
  eq(g, [], '太短的标题（规范化后不到 12 个字符）不归组')
  eq(findDuplicateGroups([]), [], '空列表')
}
{
  // 传递：1 和 2 DOI 相同，2 和 3 标题相同 → 三个一组
  const g = findDuplicateGroups([
    item(1, 'Paper alpha one two three', '10.1000/abc'),
    item(2, 'Paper alpha one two three', '10.1000/abc'),
    item(3, 'Paper alpha one two three', null),
    item(4, 'Unrelated paper about something else')
  ])
  eq(g, [[1, 2, 3]], '传递归组')
}

// ---- 全文分词
eq(tokenize('故障诊断 bearing Fault 2025'), '故障 障诊 诊断 bearing fault 2025', '中文按两字、西文按词（小写）')
eq(tokenize(''), '', '空文字')
eq(tokenize('深度学习'), '深度 度学 学习', '四个字三个二元组')
eq(tokenize('中'), '', '单个字不产出二元组')
{
  const terms = queryTerms('故障诊断 Bearing')
  eq(terms, [{ term: '故障诊断', bigrams: ['故障', '障诊', '诊断'] }, { term: 'bearing' }], '查询词解析')
  eq(buildMatch(terms), '"故障 障诊 诊断" AND "bearing"*', 'FTS5 表达式：中文短语 + 西文前缀')
  eq(buildMatch(queryTerms('a"b(c)')), '"abc"*', '查询里的特殊字符去掉')
  eq(buildMatch(queryTerms('诊')), '', '单个汉字不走 FTS（走 LIKE）')
  eq(queryTerms('   '), [], '空查询')
}

// ---- 参考文献解析
eq(extractDoi('… Mech. Syst. Signal Process. 2025. DOI: 10.1016/j.ymssp.2025.112541.'), '10.1016/j.ymssp.2025.112541', '参考文献里的 DOI 去掉末尾句点')
eq(extractDoi('no doi here'), null, '没有 DOI')
eq(extractDoi('https://doi.org/10.1109/TIM.2025.1234567'), '10.1109/TIM.2025.1234567', 'DOI 链接')
eq(guessRefTitle('[1] A. Author, B. Author, "A novel method for bearing fault diagnosis," Mech. Syst. Signal Process., 2025.'), 'A novel method for bearing fault diagnosis', '引号里的题名')
eq(
  guessRefTitle('张保山, 张琳, 张搏. 基于故障风险标尺的复杂装备健康状态分类模型[J]. 系统工程与电子技术, 2020, 42(2): 489-496.'),
  '基于故障风险标尺的复杂装备健康状态分类模型',
  'GB/T 7714 写法：[J] 前面那一段'
)
eq(guessRefTitle('[3] Y. Wang et al., "FD-LLM: large language model for fault diagnosis," arXiv:2412.01218, 2024.'), 'FD-LLM: large language model for fault diagnosis', '带冒号的题名')
eq(guessRefTitle('something without quotes or type markers'), null, '猜不出题名')

console.log(`文献管理：全部通过，${n} 条断言`)
