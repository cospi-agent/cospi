// 面板静态面验收:gzip、进程内缓存、哈希资产永久缓存、SPA 深链回退。
// 静态路径不读 engine,故用空对象即可;数据面另由 auth/acl 测试覆盖。
// 用 node:http 裸请求,避免 fetch/undici 自动解压把 content-encoding 藏掉。
import { createServer, request } from "node:http";
import { gunzipSync } from "node:zlib";
import { mountPanel } from "../packages/webview/src/index.ts";

const ok = (c, m) => {
  if (!c) {
    console.error("FAIL:", m);
    process.exit(1);
  }
};

const panel = mountPanel({});
const server = createServer((req, res) => {
  if (!panel(req, res, new URL(req.url ?? "/", "http://panel.local"))) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not panel");
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

function get(path, headers = {}, method = "GET") {
  const { promise, resolve, reject } = Promise.withResolvers();
  const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on("error", reject);
  req.end();
  return promise;
}

try {
  // 1) 入口壳
  const html = await get("/panel");
  ok(html.status === 200, "/panel 应 200");
  ok(html.headers["cache-control"] === "no-store", "index.html 应 no-store");
  ok((html.headers["content-type"] ?? "").includes("text/html"), "入口应是 HTML");
  const shell = html.body.toString("utf8");
  ok(shell.includes('<div id="root">'), "/panel 应返回 SPA 壳");
  ok(shell.includes("/panel/assets/"), "壳应引用 /panel/assets/ 构建产物");

  const asset = shell.match(/(?:src|href)="(\/panel\/assets\/[^"]+)"/)?.[1];
  ok(asset, "壳里应能找到构建资产引用");

  // 2) 不支持 gzip(identity):明文 + immutable + content-length
  const plain = await get(asset, { "accept-encoding": "identity" });
  ok(plain.status === 200, "资产应 200(免鉴权静态面)");
  ok(plain.headers["content-encoding"] === undefined, "identity 时不应压缩");
  ok((plain.headers["cache-control"] ?? "").includes("immutable"), "哈希资产应 immutable");
  ok(Number(plain.headers["content-length"]) === plain.body.length, "content-length 应与明文一致");

  // 3) 支持 gzip:必须真的压缩且解压后与明文逐字节一致
  const gz = await get(asset, { "accept-encoding": "gzip" });
  ok(gz.status === 200, "gzip 资产应 200");
  ok(gz.headers["content-encoding"] === "gzip", "应协商出 gzip");
  ok((gz.headers["vary"] ?? "").toLowerCase().includes("accept-encoding"), "应带 vary: accept-encoding");
  ok(gz.body[0] === 0x1f && gz.body[1] === 0x8b, "gzip magic 应为 1f 8b");
  ok(Number(gz.headers["content-length"]) === gz.body.length, "content-length 应与压缩体一致");
  ok(gunzipSync(gz.body).equals(plain.body), "gzip 解压后应与明文一致");
  ok(gz.body.length < plain.body.length, "压缩后应更小");

  // 4) HEAD:有 Content-Length 但零 body
  const head = await get(asset, {}, "HEAD");
  ok(head.status === 200, "HEAD 应 200");
  ok(Number(head.headers["content-length"]) > 0, "HEAD 也应给 content-length");
  ok(head.body.length === 0, "HEAD 不应有 body");

  // 5) SPA 深链回退到 index.html,而不是 404
  for (const deep of ["/panel/tickets/tkt_1", "/panel/board"]) {
    const r = await get(deep);
    ok(r.status === 200, `${deep} 应回退 index.html`);
    ok(r.body.toString("utf8").includes('<div id="root">'), `${deep} 应返回 SPA 壳`);
  }

  // 6) 缓存命中:同一文件二次请求仍正确(内容不变)
  const again = await get(asset, { "accept-encoding": "identity" });
  ok(again.body.equals(plain.body), "缓存命中后内容应一致");

  console.log(`panel-perf-test: 全部通过 · ${asset.split("/").pop()} ${plain.body.length}B → ${gz.body.length}B gzip (${Math.round((1 - gz.body.length / plain.body.length) * 100)}% 更小)`);
} finally {
  server.close();
}
