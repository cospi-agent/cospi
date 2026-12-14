// skills→worker 消费链(内核 v8):settings.skills 注入 + 软链兜底 + pi 真实发现器(loadSkillsFromDir)可解析。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeAgentDir } from "../packages/kernel/src/agentdir.ts";

const stateDir = mkdtempSync(join(tmpdir(), "cospi-skill-"));
mkdirSync(join(stateDir, "skills", "demo"), { recursive: true });
writeFileSync(join(stateDir, "skills", "demo", "SKILL.md"), "---\nname: demo-skill\ndescription: probe skill for wiring test\n---\n# Demo\n");

const dir = materializeAgentDir(stateDir, 3470, ["worker"], "tok");

// ① settings.skills 显式路径(pi loadSkills 只吃这个;includeDefaults=false 默认目录不扫)
const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
assert.deepEqual(settings.skills, [join(stateDir, "skills")]);

// ② 软链兜底:工作区工具也能摸到
assert.ok(readFileSync(join(dir, "skills", "demo", "SKILL.md"), "utf8").includes("demo-skill"));

// ③ pi 的真实发现器:settings.skills 指到的目录确实解析出技能(loadSkillsFromDir 语义)
const skillsJs = new URL("../packages/kernel/node_modules/@earendil-works/pi-coding-agent/dist/core/skills.js", import.meta.url);
const skillsMod = await import(skillsJs.href);
const r = skillsMod.loadSkillsFromDir({ dir: join(stateDir, "skills"), source: "user" });
assert.equal(r.skills.length, 1);
assert.equal(r.skills[0].name, "demo-skill");
assert.ok(r.skills[0].description.includes("probe skill"));
const prompt = skillsMod.formatSkillsForPrompt(r.skills, "read");
assert.ok(prompt.includes("demo-skill") && prompt.includes("<available_skills>"));

rmSync(stateDir, { recursive: true, force: true });
console.log("skill-wiring-test: OK");
