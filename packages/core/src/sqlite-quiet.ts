// node:sqlite 实验告警静音器(必须先于 node:sqlite 被求值——ESM 同级 import 按声明序)。
const prior = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name === "ExperimentalWarning" && /SQLite/i.test(w.message)) return;
  for (const l of prior) l(w);
  if (prior.length === 0) console.error(`(node) ${w.name}: ${w.message}`);
});
