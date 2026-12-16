// issue#72/#73 测试夹具:本地 @cospi scope registry(独立进程)。
// 为什么必须独立进程:测试本体大量用 spawnSync 跑 CLI/npm——同进程 HTTP 服务会被堵死事件循环、
// 一个请求都应答不了(release-smoke 的同款教训),npm 只会 FETCH_ERROR 无限重试。
// 用法:node tools/fixtures/upgrade-registry.mjs <box 目录> <latest 版本>
//   box 下按 pack-<version>/<flat>-<version>.tgz + stage-<version>/<flat>/package.json 组织;
//   就绪后打印一行 `PORT <n>` 常驻,直到被 kill;@cospi/* 之外一律 404(第三方走官方 registry)。
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";

const box = process.argv[2];
const latest = process.argv[3];
if (!box || !latest) {
  console.error("用法: upgrade-registry.mjs <box> <latest>");
  process.exit(2);
}

const entries = [];
for (const dir of readdirSync(box).filter((d) => d.startsWith("pack-"))) {
  const version = dir.slice("pack-".length);
  for (const file of readdirSync(join(box, dir))) {
    const flat = file.replace(/-\d+\.\d+\.\d+\.tgz$/, ""); // cospi-core-0.4.0.tgz → cospi-core(= 暂存目录名)
    const manifest = JSON.parse(readFileSync(join(box, `stage-${version}`, flat, "package.json"), "utf8"));
    entries.push({ name: manifest.name, version, manifest, path: join(box, dir, file) });
  }
}

let port = 0;
const server = createServer((req, res) => {
  const path = decodeURIComponent(String(req.url ?? "/").split("?")[0]);
  if (path.startsWith("/tarballs/")) {
    const file = basename(path);
    const version = file.match(/-(\d+\.\d+\.\d+)\.tgz$/)?.[1];
    const p = version ? join(box, `pack-${version}`, file) : null;
    if (!p || !existsSync(p)) {
      res.writeHead(404);
      return void res.end("{}");
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    return void res.end(readFileSync(p));
  }
  const name = path.replace(/^\//, "");
  const mine = entries.filter((e) => e.name === name);
  if (mine.length === 0) {
    res.writeHead(404);
    return void res.end("{}");
  }
  const versions = {};
  for (const e of mine) {
    const buf = readFileSync(e.path);
    versions[e.version] = {
      ...e.manifest,
      dist: {
        tarball: `http://127.0.0.1:${port}/tarballs/${basename(e.path)}`,
        integrity: `sha512-${createHash("sha512").update(buf).digest("base64")}`,
        shasum: createHash("sha1").update(buf).digest("hex"),
      },
    };
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ name, "dist-tags": { latest }, versions }));
});

server.listen(0, "127.0.0.1", () => {
  port = server.address().port;
  console.log(`PORT ${port}`);
});
