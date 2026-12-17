// Docker 启动面验收(issue:容器化):构建镜像 → 启动 → /admin/health 探活 → doctor 就绪 → 干净停。
// 需要本机 docker daemon;CI 上为可选步骤(continue-on-error)。零外网(基础层拉取除外)。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let fails = 0;
const ok = (c, m) => { console.log(`${c ? "ok  " : "FAIL"} ${m}`); if (!c) fails++; };
// issue#83 缺陷B:冷缓存 docker build 实测 2-3min,120s 必假红;构建步独立 300s,失败打全量构建尾部(管道不许吃错)。
const sh = (cmd, timeout = 120_000) => spawnSync("bash", ["-c", cmd], { encoding: "utf8", timeout });
if (sh("docker info >/dev/null 2>&1").status !== 0) {
  console.log("docker-test: docker daemon 不可用,SKIP(本地/CI 可选)");
  process.exit(0);
}
const tag = "cospi-test-" + Date.now();
const name = "cospi-docker-test-" + Date.now();
const build = sh(`docker build -t ${tag} . 2>&1`, 300_000);
if (build.status !== 0) {
  // 失败=打构建全量尾部(冷缓存超时/语法错/DNS 假红一目了然),不只留光杆 FAIL。
  console.error("docker build 失败尾部:\n" + String(build.stdout ?? build.stderr).split("\n").slice(-40).join("\n"));
} else {
  console.log(String(build.stdout).split("\n").slice(-3).join("\n"));
}
ok(build.status === 0, `镜像构建 ${build.status === 0 ? "OK" : build.stdout.slice(-120)}`);
if (build.status !== 0) process.exit(1);
const run = sh(`docker run -d --name ${name} -e COSPI_TEMPLATE=personal ${tag}`);
ok(run.status === 0, "容器启动");
let up = false;
for (let i = 0; i < 40 && !up; i++) {
  sh("sleep 3");
  up = sh(`docker exec ${name} node -e "fetch('http://127.0.0.1:3470/admin/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`).status === 0;
}
ok(up, "/admin/health 探活(容器内首启自举 + 前台 daemon)");
const logs = sh(`docker logs ${name} 2>&1`).stdout;
ok(/entrypoint.*cospi create|首次启动/.test(logs) && /daemon on /.test(logs), "首启自举 create + 前台 daemon 日志");
const doc = sh(`docker exec ${name} cospi doctor 2>&1`).ok ?? sh(`docker exec ${name} cospi doctor 2>&1`);
ok(String(doc.stdout).includes("gw.json"), "容器内 cospi doctor 就绪(gw.json 面)");
ok(sh(`docker rm -f ${name}`).status === 0 && sh(`docker rmi ${tag}`).status === 0, "干净停 + 镜像清理");
console.log(fails ? `docker-test: ${fails} 处失败` : "docker-test: OK");
if (fails) process.exit(1);
