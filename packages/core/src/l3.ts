/**
 * L3 回归台架的宿主侧纯件(§44 / 06 单):
 *  - resolveEvidence:证据引用必须真实可解析——`file:start[-end]` 指向语料里真实存在的
 *    文件与行号区间。报告里的"行号"不是装饰,解析失败=假证据,重放判负。
 *  - redactPii:L3 回归集快照落盘前强制脱敏(§33.6 泄漏面收口)——密钥/口令/邮箱/IP/
 *    家目录/手机号一律 [REDACTED:*],宁可过杀。
 */

export interface EvidenceRefLike {
  type?: string;
  ref?: string;
  quote?: string;
}

export interface ResolveResult {
  ok: boolean;
  why?: string;
}

const REF_RE = /^([\w./-]+):(\d+)(?:-(\d+))?$/;

/** 证据 ref=`<语料文件>:<起行>[-<止行>]`;文件缺失/行越界/区间倒挂=不可解析。 */
export function resolveEvidence(corpus: Record<string, string>, ev: EvidenceRefLike): ResolveResult {
  const ref = String(ev?.ref ?? "");
  const m = REF_RE.exec(ref);
  if (!m) return { ok: false, why: `ref 不是 file:line[-line] 形态: ${ref.slice(0, 80)}` };
  const file = corpus[m[1]];
  if (file === undefined) return { ok: false, why: `语料无此文件: ${m[1]}` };
  const lines = file.split("\n").length;
  const start = Number(m[2]);
  const end = m[3] === undefined ? start : Number(m[3]);
  if (start < 1 || end < start || end > lines) return { ok: false, why: `行区间越界 ${m[2]}-${m[3] ?? start}(文件共 ${lines} 行)` };
  return { ok: true };
}

const PATTERNS: { name: string; re: RegExp; repl: string }[] = [
  { name: "key", re: /\bsk-[A-Za-z0-9_-]{12,}\b/g, repl: "[REDACTED:key]" },
  { name: "token", re: /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi, repl: "Bearer [REDACTED:token]" },
  { name: "secret", re: /\b(password|passwd|secret|api_key|apikey|access_token)\b(\s*[:=]\s*)"?[^\s"',;]+/gi, repl: "$1$2[REDACTED:secret]" },
  { name: "email", re: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, repl: "[REDACTED:email]" },
  { name: "ip", re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g, repl: "[REDACTED:ip]" },
  { name: "path", re: /(?:\/Users|\/home)\/[A-Za-z0-9._-]+/g, repl: "[REDACTED:path]" },
  { name: "phone", re: /\b1[3-9]\d{9}\b/g, repl: "[REDACTED:phone]" },
];

/** 全模式扫一遍;返回脱敏文本与逐模式命中数(hits 供审计:脱敏本身也要可审计)。 */
export function redactPii(text: string): { text: string; hits: Record<string, number> } {
  const hits: Record<string, number> = {};
  let out = text;
  for (const p of PATTERNS) {
    const n = (out.match(p.re) ?? []).length;
    if (n > 0) {
      hits[p.name] = n;
      out = out.replace(p.re, p.repl);
    }
  }
  return { text: out, hits };
}
