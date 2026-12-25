---
name: plugin-dev
description: 插件开发指南——最小模板、权限声明、热测试与卸载规范
---

# 插件开发指南

## 最小模板

```ts
// plugins/hello.ts —— 默认导出 setup;错误不外溢,日志走 api.log
import type { PluginApi } from "@cospi/plugin";

export default async function setup(api: PluginApi, config: { greeting?: string }): Promise<void> {
  api.submit({ text: config.greeting ?? "hello", channel: "plugin:hello" }); // permission: submit
}
```

工程根 `plugins.json` 登记后装载：

```json
[{ "name": "hello", "module": "./plugins/hello.ts", "enabled": true, "permissions": ["submit"], "config": { "greeting": "早报" } }]
```

## 权限声明（不写 = 无能力,调用即抛)

权限词表**唯一真源 = `packages/core/src/perms.ts`**:`PERMISSIONS`(封闭、只增不改)+ `DOMAINS`(七域)+ `ROLE_DOMAINS`(角色→域模板)+ `LEGACY_PERMISSION_MAP`(老词零迁移映射)。⛔ 本文件不抄词表内容与条数(抄了必腐,以那个文件为准)。
只声明真用到的(**未声明 = 调用即抛 `permission "x" not declared"`**);`role` 按 `ROLE_DOMAINS` 给域,`requires`/`provides` 声明依赖与服务,`api.deps` 取依赖服务。

## 定时与事件

- `api.every(seconds, job)`:`cron` 权限;崩溃安全(next_ts 持久化,重启不双发);occurrence 重叠跳过。
- `api.onEvent(fn)`:`events` 权限;与 hooks 同一根事件总线,回调形 `{ts,type,subject,data}`。
- `api.trigger({kind,text,source,key})`:`trigger` 权限;key 去重(watchdog 式"同一进展点只报一次")。

## 自有 HTTP 面(webhook 型入站)

```ts
api.http({ method: "POST", path: "webhook", handler: async (req, res) => { /* /v1/plugin/<name>/webhook */ } });
```

## 插件页面(面板「插件页」区域,对齐 magpie page)

```ts
api.page({ name: "home", title: "我的页面", path: "page/home", html: "<!doctype html><h1>hi</h1>" });
```

声明后 GET `/v1/plugin/<name>/page/home` 直接出 HTML,并出现在面板「插件页」tab(iframe + sandbox 渲染,**默认不发 Bearer**);
需声明 `http` 权限;插件 reload/卸载时自动摘掉。

## 热测试与卸载

```bash
cospi plugin install ./plugins/hello.ts   # 暂存+原子切换,旧版本可回滚
cospi plugin inspect hello                # 权限/依赖/装载状态
cospi doctor                              # 装载链自检
cospi plugin remove hello                 # 按 scope 精确卸载
```

规范:setup 不抛致命错(单插件失败只断自身子树);不在工程根写文件(产物走 api.effect/资产系统);卸载不留常驻定时。
