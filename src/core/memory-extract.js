/**
 * 从用户输入中抽取记忆候选的确定性规则。
 *
 * 这是没有额外模型调用时的保守捕获：
 *   - 显式「记住……」；
 *   - 用户明确说出的自我介绍/偏好/居住地/工作地/生日。
 *
 * 疑问句、否定指令和过长句子会被跳过；结果只作为候选，由调用方决定是否写入。
 */

const QUESTION_MARKERS = /[?？]|吗|什么|哪|谁|几|怎么|多少|是否|是不是|如何|为什么|啥/;

function clean(value) {
  return String(value ?? '')
    .replace(/^[：:，,\s]+/, '')
    .replace(/[。！？!?；;]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** 显式「记住」：返回去掉指令后的完整内容，没有则返回 null。 */
export function extractExplicitMemory(prompt) {
  const text = String(prompt ?? '');
  const match = text.match(
    /(?:^|[。！？!?；;\n\s])(?:(?:请|帮我|你|你要|要)\s*)*(?:记住|记一下|记下|别忘了|remember(?:\s+that)?)\s*[：:，,]?\s*([\s\S]+)/i,
  );
  const captured = clean(match?.[1] ?? '');
  if (!captured) return null;
  return {
    text: truncate(captured, 1000),
    evidence: truncate(text.trim(), 1000),
  };
}

function splitSentences(prompt) {
  return String(prompt ?? '')
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[。！？!?；;])/))
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function candidateFor(sentence) {
  const body = sentence.replace(/[。！？!?；;]+$/, '').trim();
  if (body.length < 3 || body.length > 160) return null;
  if (QUESTION_MARKERS.test(body)) return null;

  const rules = [
    { pattern: /^我(?:叫|的名字是|名字是)(.{1,30})$/, kind: 'fact', format: (value) => `用户的名字是 ${value}` },
    { pattern: /^我(?:最|比较|很)?喜欢(.{1,60})$/, kind: 'preference', format: (value) => `用户喜欢 ${value}` },
    { pattern: /^我(?:不喜欢|不太喜欢|不爱|讨厌)(.{1,60})$/, kind: 'preference', format: (value) => `用户不喜欢 ${value}` },
    { pattern: /^我(?:现在)?住在(.{1,40})$/, kind: 'fact', format: (value) => `用户住在 ${value}` },
    { pattern: /^我在(.{1,40})工作$/, kind: 'fact', format: (value) => `用户在 ${value} 工作` },
    { pattern: /^我的生日是(.{1,30})$/, kind: 'fact', format: (value) => `用户的生日是 ${value}` },
  ];

  for (const rule of rules) {
    const match = body.match(rule.pattern);
    if (!match) continue;
    const value = clean(match[1]).replace(/[，,].*$/, '').trim();
    if (!value || QUESTION_MARKERS.test(value)) continue;
    return {
      text: rule.format(value),
      kind: rule.kind,
      tags: ['auto'],
      evidence: truncate(sentence, 300),
    };
  }
  return null;
}

/** 自动捕获：最多三条，按句子顺序返回。 */
export function extractAutoMemories(prompt) {
  const results = [];
  const seen = new Set();
  for (const sentence of splitSentences(prompt)) {
    const candidate = candidateFor(sentence);
    if (!candidate || seen.has(candidate.text)) continue;
    seen.add(candidate.text);
    results.push(candidate);
    if (results.length >= 3) break;
  }
  return results;
}
