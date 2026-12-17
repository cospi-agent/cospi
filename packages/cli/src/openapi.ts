// daemon HTTP 面的 OpenAPI 3.1 描述(纯数据对象,零逻辑零依赖):
//  - /v1/*:packages/cli/src/routes.ts adminRouter 的路由面(含 /v1/admin/* 与新增 /v1/admin/logs/tail);
//  - /v1/auth、/v1/auth/check:票面交换面(Bearer ↔ httpOnly cookie,modelgw auth);
//  - /v1/plugin/{name}/{path}:插件 HTTP 入站面(方法/形制由插件声明);
//  - /panel/*:面板只读面(webview;/panel/events 为 SSE);
//  - /openapi.json:本文档自身。
// #77 权限分级(全文档统一口径):admin 票=全量;普通票(chat/panel/worker)=仅本人资源;
// 他票资源(foreign)=403,查无=404。admin 票面语义见 components.securitySchemes。
// 序列化收口:tools/openapi-gen.mjs 生成 docs/openapi.json,tools/openapi-test.mjs 校验漂移与覆盖。
export const OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "cospi daemon API",
    version: "1.0.0",
    description:
      "cospi 个人数字员工底座 daemon 的 HTTP 只读/命令面(Event → Trigger → Ticket → Executor → Report(+ledger))。" +
      "本文档版本独立于包版本。覆盖 cli 路由面(/v1/*)、票面交换(/v1/auth)、插件入站(/v1/plugin/{name}/{path})与面板只读面(/panel/*)。" +
      "模型网关口(/v1/models、/v1/chat/completions、/admin/health、/admin/reload)不在此文档内。" +
      "鉴权口径(#77):daemon 启动生成 0600 本地凭据 daemon.secret,同机 CLI/MCP 自动携带;" +
      "admin 全量读写、普通票仅本人资源、他票资源(foreign)一律 403(查无 404)。",
  },
  servers: [{ url: "http://127.0.0.1:3470", description: "本机 daemon(gw.json 的 port;`cospi daemon` 默认 3470)" }],
  security: [{ bearerAuth: [] }],
  paths: {
    "/openapi.json": {
      get: {
        summary: "本 OpenAPI 文档",
        description: "纯文档面,端点自身零鉴权(不含任何运行时数据)。内容 = JSON.stringify(OPENAPI_SPEC)。",
        security: [],
        responses: {
          "200": {
            description: "OpenAPI 3.1 文档本体",
            content: { "application/json": { schema: { type: "object", description: "本文件 docs/openapi.json 的同形对象" } } },
          },
        },
      },
    },
    "/v1/auth": {
      post: {
        summary: "票面换 httpOnly cookie",
        description:
          "POST {token} 换 cospi_token httpOnly cookie(面板/SSE 的 EventSource 不能带 header)。无鉴权口:请求本体就是凭据。" +
          "载荷上限 64KiB(超过 413)。成功回票面 user/scope,不回显 token。",
        security: [],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["token"], properties: { token: { type: "string", description: "daemon.secret 共享票 / principals.json 具名票 / OAuth JWT" } } } } },
        },
        responses: {
          "200": {
            description: "换 cookie 成功;Set-Cookie: cospi_token=<token>; HttpOnly; SameSite=Strict",
            content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, user: { type: "string" }, scope: { type: "string", enum: ["panel", "chat", "admin", "worker"] } } } } },
          },
          "401": { description: "bad token(票面无效)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "body too large(>64KiB)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/auth/check": {
      get: {
        summary: "bootstrap 登录态探测",
        description: "无鉴权(bootstrap 用,不回显 token):报告闸是否开启(required)与当前凭据是否有效(ok)。",
        security: [],
        responses: {
          "200": {
            description: "登录态",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { required: { type: "boolean" }, ok: { type: "boolean" }, user: { type: "string" } },
                  required: ["required", "ok"],
                },
              },
            },
          },
        },
      },
    },
    "/v1/chat": {
      post: {
        summary: "对话/派单(chat 面)",
        description:
          "Router 对话入口。归因铁律:identity/user 只来自已验证票面(principalOf)或受信渠道面(legacy 共享票自报照旧),其余自报一概不采信。" +
          "在途取消见 /v1/chat/cancel。#77:普通票仅本人派单。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["message"],
                properties: {
                  message: { type: "string" },
                  user: { type: "string", description: "仅 legacy 共享票的自报生效" },
                  person: { type: "string", description: "受信面声明/本人票面,否则不采信" },
                  channel: { type: "string" },
                  session: { type: "string", description: "会话键(取消粒度),缺省 default" },
                  identity: { type: "object", description: "受信渠道 resolveSender 入站:{provider,external_id}", properties: { provider: { type: "string" }, external_id: { type: "string" } } },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "Router 回复", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / message required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "499": { description: "cancelled(会话被 /v1/chat/cancel 取消)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "502": { description: "上游模型调用失败", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "503": { description: "router alias not configured in gw.json", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/chat/cancel": {
      post: {
        summary: "取消在途 chat",
        description: "会话级 abort:命中即中断对应上游调用(不只断客户端连接)。session 缺省 default。",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { session: { type: "string" } } } } } },
        responses: {
          "200": { description: "{ok:true,cancelled:是否真有在途会话被取消}", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, cancelled: { type: "boolean" } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/submit": {
      post: {
        summary: "提交任务(建票)",
        description:
          "建 Ticket 的命令面。归因:已验证票面 user 强制(自报作废);legacy 受信渠道面自报照旧;identity 命中映射才换 person。" +
          "#77:普通票仅本人;admin 全量。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["text"],
                properties: {
                  text: { type: "string" },
                  channel: { type: "string" },
                  alias: { type: "string" },
                  user: { type: "string", description: "仅 legacy 自报生效" },
                  person: { type: "string" },
                  identity: { type: "object", properties: { provider: { type: "string" }, external_id: { type: "string" } } },
                  envTier: { type: "string", enum: ["l1"] },
                  repo: { type: "string" },
                  execHint: { type: "string", enum: ["external", "human"] },
                  caps: { type: "array", items: { type: "string" } },
                  kind: { type: "string", enum: ["triage"] },
                  maxCalls: { type: "number" },
                  maxTokens: { type: "number" },
                  public: { type: "boolean" },
                  destructive: { type: "string", enum: ["artifact", "reversible", "irreversible"] },
                  reviewOf: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "201": { description: "建票成功 {ok:true,...}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / text required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/identity": {
      post: {
        summary: "身份管理(list/issue/bind/revoke)",
        description: "admin/legacy 专属(chat/降权票连认领码都发不了)。bind 所有权:具名票只许绑本人(不符 403 + identity.bind_forbidden 留痕)。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["op"],
                properties: {
                  op: { type: "string", enum: ["list", "issue", "bind", "revoke"] },
                  provider: { type: "string" },
                  external_id: { type: "string" },
                  code: { type: "string" },
                  person: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "op 结果(persons/identities/pending、认领码、绑定/解绑结果)", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / 参数缺失 / 未知 op", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "identity admin requires admin scope / 绑定他人的身份(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/trigger": {
      post: {
        summary: "入触发队列",
        description:
          "事件入 trigger_queue(source ∈ manual|webhook|cron|domain|watchdog|channel)。具名票仅允许 source=manual;其余 source 需 admin/legacy。" +
          "过滤只决定进不进 Router,ignore 一定留痕计数。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["kind", "text"],
                properties: { kind: { type: "string" }, text: { type: "string" }, source: { type: "string", enum: ["manual", "webhook", "cron", "domain", "watchdog", "channel"] }, key: { type: "string" } },
              },
            },
          },
        },
        responses: {
          "201": { description: "入队成功 {ok:true,...}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / kind 和 text 必填 / 未知 source", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "trigger source denied: 全局触发队列(具名票仅允许 manual)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/exec/poll": {
      get: {
        summary: "执行体拉任务",
        description: "拉取协议第一步(中心永不主动连执行体):空数组=正常。executor 出身=已验证票面优先,legacy 自报照旧。worker 票面可达。",
        parameters: [
          { name: "caps", in: "query", description: "逗号分隔能力表", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer", default: 5 } },
          { name: "executor", in: "query", description: "仅 legacy 共享票的自报生效", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "{tasks:[...]}", content: { "application/json": { schema: { type: "object", properties: { tasks: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/exec/claim": {
      post: {
        summary: "认领任务(单行 CAS,冲突 409)",
        description:
          "issue#18:executor 身份=token 票面,不接受 body 覆盖(具名票自报名与票面不符=伪造 403 零副作用)。成功随租约发 worker 票面(任务面)。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ticket_id"],
                properties: { ticket_id: { type: "string" }, caps: { type: "array", items: { type: "string" } }, executor: { type: "string" }, ttl_ms: { type: "number" } },
              },
            },
          },
        },
        responses: {
          "200": { description: "认领成功 {ok,leaseId,token(worker 票面)}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "executor forgery refused: executor 身份=token 票面", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { description: "CAS 冲突(已被他人认领)", content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
    "/v1/exec/heartbeat": {
      post: {
        summary: "租约心跳(续租,失效 410)",
        description: "P0-3:租约只许其 executor(已验证)心跳;归属不符 403 + exec.lease_forbidden 留痕。",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["lease_id"], properties: { lease_id: { type: "string" } } } } } },
        responses: {
          "200": { description: "续租成功", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "lease ownership mismatch (see exec.lease_forbidden event)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "410": { description: "租约已失效(过期被 watchdog 回收)", content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
    "/v1/exec/report": {
      post: {
        summary: "回写执行结果 + 用量",
        description: "P0-3:回写必须来自该租约的 executor(已验证),不符 403 + exec.report_forbidden 留痕;迟到回执 409 并写 exec.late_report。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["lease_id"],
                properties: {
                  lease_id: { type: "string" },
                  ok: { type: "boolean" },
                  result: { type: "string" },
                  error: { type: "string" },
                  usage: { type: "object", properties: { tokens_in: { type: "number" }, tokens_out: { type: "number" }, cost: { type: "number" } } },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "回执成功", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "lease ownership mismatch (see exec.report_forbidden event)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { description: "late report rejected (see exec.late_report event)", content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
    "/v1/usage": {
      get: {
        summary: "用量台账汇总",
        description:
          "#77:chat 级票只见本人;admin/legacy 可看全量或指定 user;?person= 收窄到该人(admin/legacy 也照此收口)。汇总按 basis(settled / reported_external)分列,unreported 单独计数。",
        parameters: [
          { name: "user", in: "query", description: "仅 admin/legacy 可指定他人", schema: { type: "string" } },
          { name: "person", in: "query", description: "查看视角收窄(门面每请求带人)", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "{rows:[...]}", content: { "application/json": { schema: { type: "object", properties: { rows: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/triage/ask": {
      post: {
        summary: "人工反问(带候选选项)",
        description: "issue#18 票据归属闸:admin/legacy 或票主(user/person 相符)才可动人回合;他票 403、查无 404——零副作用。反问必须给候选选项。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ticket_id", "question"],
                properties: {
                  ticket_id: { type: "string" },
                  question: { type: "string" },
                  options: { type: "array", items: { type: "string" } },
                  default_option: { type: "string" },
                  deadline_hours: { type: "number" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "反问已挂上 {ok:true,...}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / 回执不在候选等", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "ticket write denied: ticket(仅票主 user/person 或 admin)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket (for this principal)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/triage/reply": {
      post: {
        summary: "人工回执(必须属于候选)",
        description: "与 /v1/triage/ask 同闸(票主或 admin/legacy;他票 403、查无 404)。超时按默认选项继续并标 assumed。",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["ticket_id", "choice"], properties: { ticket_id: { type: "string" }, choice: { type: "string" } } } } },
        },
        responses: {
          "200": { description: "回执成功 {ok:true,...}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / choice 不在候选", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "ticket write denied: ticket(仅票主 user/person 或 admin)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket (for this principal)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/wiki-acl": {
      post: {
        summary: "wiki 页 ACL 单写者入口",
        description: "CLI wiki --acl 的单写者入口(CLI 不直写 SQLite)。#77:admin/legacy 或页主(workspaces/<caller>/ 本人页);他人页/_shared/普通仓=403 零副作用。无行视为 public,坏值 fail-closed。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["target", "acl"],
                properties: { target: { type: "string", description: "<repo>/<path.md>" }, acl: { description: "public 或非空名单", oneOf: [{ type: "string", enum: ["public"] }, { type: "array", items: { type: "string" } }] } },
              },
            },
          },
        },
        responses: {
          "200": { description: "{ok:true,target,acl}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / target 或 acl 形不合法", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "wiki-acl denied: wiki 页(workspaces/<person>/ 仅本人;其余仓与 _shared 仅 admin)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/env": {
      get: {
        summary: "env KV 列表(残影)",
        description: "只能设不能读:GET 只回键名残影等非敏感面;值不出进程(出口脱敏口径)。任何在场票面可读。",
        responses: {
          "200": { description: "{rows:[...]}", content: { "application/json": { schema: { type: "object", properties: { rows: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      post: {
        summary: "env KV 写",
        description: "admin/legacy 专属(env_kv 写)。key 需为环境变量名形([A-Za-z_][A-Za-z0-9_]*)。",
        security: [{ adminAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["key", "value"], properties: { key: { type: "string" }, value: { type: "string" } } } } } },
        responses: {
          "200": { description: "{ok:true,hint}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / key 形不合法", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "admin scope required(env_kv 写)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        summary: "env KV 删",
        description: "admin/legacy 专属。",
        security: [{ adminAuth: [] }],
        parameters: [{ name: "key", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "{ok:true}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "admin scope required(env_kv 删)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "405": { description: "method not allowed", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/plugin": {
      get: {
        summary: "插件市场目录 + 已装清单",
        description: "任何在场票面可读;市场不可达时降级回 {market:[],market_error}。",
        responses: {
          "200": { description: "{market_url,market_is_default,market,installed}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      post: {
        summary: "插件管理(install/enable/disable/remove/market/source-*)",
        description: "admin/legacy 专属(plugins 写)。op ∈ install|enable|disable|remove|market|source-add|source-remove|source-use。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["op"],
                properties: { op: { type: "string", enum: ["install", "enable", "disable", "remove", "market", "source-add", "source-remove", "source-use"] }, name: { type: "string" }, from: { type: "string" }, url: { type: ["string", "null"], description: "market: null/default=回官方市场" } },
              },
            },
          },
        },
        responses: {
          "200": { description: "op 结果", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / unknown op / 参数缺失", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "admin scope required(plugins 写)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "没有插件: <name>", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/tickets": {
      get: {
        summary: "票据列表",
        description: "#77:admin/legacy 全量;普通票仅本人(user/person 相符);?person= 收窄(admin/legacy 也照收);public 票恒可见。",
        parameters: [
          { name: "stage", in: "query", schema: { type: "string" } },
          { name: "person", in: "query", description: "查看视角收窄", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "{tickets:[...]}", content: { "application/json": { schema: { type: "object", properties: { tickets: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/ticket": {
      get: {
        summary: "票据详情",
        description: "#77:可见性同列表;他票不可见 → 404(查无,不区分存在与否)。",
        parameters: [{ name: "id", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "票 + 阶段/分派等详情", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "no such ticket (for this principal)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/wiki/search": {
      get: {
        summary: "wiki 检索",
        description: "检索 SQL 带 principal 谓词;?person= 即收窄(含 admin/legacy);admin/legacy 且未收窄时全量(all)。",
        parameters: [
          { name: "q", in: "query", required: true, schema: { type: "string" } },
          { name: "repo", in: "query", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer", default: 20 } },
          { name: "person", in: "query", schema: { type: "string" } },
          { name: "source", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "{query,hits:[...]}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "q required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/wiki/tree": {
      get: {
        summary: "wiki 目录树",
        description: "收窄口径同 /v1/wiki/search。",
        parameters: [{ name: "person", in: "query", schema: { type: "string" } }],
        responses: {
          "200": { description: "{repos:[...]}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/wiki/page": {
      get: {
        summary: "wiki 页正文",
        description: "ACL 闸:清单收窄了正文照给=泄漏原样在,故正文同闸 viewable(repo,path,person)。",
        parameters: [
          { name: "repo", in: "query", required: true, schema: { type: "string" } },
          { name: "path", in: "query", required: true, schema: { type: "string" } },
          { name: "person", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "页内容", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "acl: page not viewable by this principal", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "page not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/tokens": {
      get: {
        summary: "票面清单(掩码)",
        description: "issue#77 凭据即身份:admin 专属。token 永远掩码回显(maskToken),动作入 domain_events(token.issued|rotated|revoked)可审计。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "[{token(掩码),user,scope}]", content: { "application/json": { schema: { type: "array", items: { type: "object" } } } } },
          "403": { description: "token 管理仅 admin(凭据即身份:admin token=管理员)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      post: {
        summary: "票面签发/轮换/作废",
        description: "admin 专属(fail-closed);单写者=daemon 命令面。#77:admin token=管理员(全量);普通票仅本人;foreign 403。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { action: { type: "string", enum: ["issue", "rotate", "revoke"], default: "issue" }, who: { type: "string", description: "用户名或旧票" }, scope: { type: "string", enum: ["admin", "panel", "chat", "worker"] }, hard_cny: { type: "number" }, soft_cny: { type: "number" } },
              },
            },
          },
        },
        responses: {
          "201": { description: "新票/轮换结果", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "token 管理仅 admin", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "无匹配凭据(who=用户名或旧票)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/workspace/curate": {
      post: {
        summary: "工作区内容提审",
        description: "issue#26(a) 工作区写收口 daemon 命令面(单写者)。curate 只以本人 person 提审(admin/legacy 例外;缺 person 400/403)。knowledge/memory 两态。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["path", "content"],
                properties: { kind: { type: "string", enum: ["knowledge", "memory"] }, path: { type: "string" }, content: { type: "string" }, summary: { type: "string" }, tags: { type: "string" }, person: { type: "string" } },
              },
            },
          },
        },
        responses: {
          "201": { description: "{ok:true,id}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / admin 缺 person", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "curate 只能以本人 person(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "workspace store unavailable", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/workspace/review": {
      post: {
        summary: "工作区内容审(approve/reject)",
        description: "review=本人自审或 admin/legacy(审他人 pending=403)。写者不能审自己的产出(互审换执行体)。卡壳状态可重试,已拒/查无 409。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["id", "decision"], properties: { id: { type: "string" }, decision: { type: "string", enum: ["approve", "reject"] }, by: { type: "string" } } },
            },
          },
        },
        responses: {
          "200": { description: "{ok:true}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / id 与 decision 必填", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "review 只能审本人 pending(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { description: "不可审(已拒/查无;卡壳状态可重试)", content: { "application/json": { schema: { type: "object" } } } },
          "503": { description: "workspace store unavailable", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/workspace/pending": {
      get: {
        summary: "工作区待审/卡壳清单",
        description: "#77:admin 全量;普通票仅本人 person 条目;?person= 收窄。",
        parameters: [{ name: "person", in: "query", schema: { type: "string" } }],
        responses: {
          "200": { description: "{rows:[pending...,stuck...]}", content: { "application/json": { schema: { type: "object", properties: { rows: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "workspace store unavailable", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/ignored-files": {
      get: {
        summary: "被忽略文件枚举",
        description: "issue#34:枚举工程目录被忽略文件清单(分类/可删性/原因)。admin 门与 /v1/admin/logs/tail 同口径(admin/legacy required)。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "{files:[...]}", content: { "application/json": { schema: { type: "object", properties: { files: { type: "array", items: { type: "object" } } } } } } },
          "403": { description: "ignored-files denied: admin/legacy required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "405": { description: "method not allowed", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/ignored-files/tail": {
      get: {
        summary: "被忽略文本日志尾行(尾部窗口 + 行分页)",
        description:
          "tailText 游标形:offset=从尾部跳过的行数;windowed=文件超出 4MiB 尾部窗口(totalLines 只数窗口内行)。" +
          "敏感红线(daemon.secret/*.secret/principals.json/oauth.json/私钥/库原始文件)一律拒;模板类含明文凭据特征同样拒。行不脱敏(文件内容原样;日志脱敏口径见 /v1/admin/logs/tail)。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "path", in: "query", required: true, description: "清单内逻辑路径", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer", default: 200, minimum: 1, maximum: 500 } },
          { name: "offset", in: "query", schema: { type: "integer", default: 0, minimum: 0 } },
        ],
        responses: {
          "200": { description: "尾行窗口(见 schemas/TailWindow)", content: { "application/json": { schema: { $ref: "#/components/schemas/TailWindow" } } } },
          "400": { description: "非文本文件,尾行查看拒绝", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "敏感红线文件 / 路径不可读(形状不合法或经符号链接出根) / admin 门", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "不在被忽略文件清单内", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/ignored-files/download": {
      get: {
        summary: "下载被忽略文件(仅非敏感制品)",
        description: "只放分类 artifacts;敏感红线/模板类含凭据特征一律 403;attachment 下载。",
        security: [{ adminAuth: [] }],
        parameters: [{ name: "path", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "application/octet-stream 附件", content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
          "403": { description: "敏感红线 / 非 artifacts 分类 / admin 门", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "不在被忽略文件清单内", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/ignored-files/clean": {
      post: {
        summary: "清理被忽略文件",
        description: "只删清单内安全可删项(cache/、已终态 tmp/、过期日志、孤立无主);敏感红线与业务文件一律拒(入 rejected)。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", properties: { paths: { type: "array", items: { type: "string" } } } } } },
        },
        responses: {
          "200": { description: "{ok:true,deleted,rejected,freed_bytes}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "ignored-files clean denied: 被忽略文件清理(仅 cache/、已终态 tmp/、过期日志、孤立无主)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/drift/scan": {
      post: {
        summary: "工程目录漂移巡检",
        description: "issue#34 运行期零变更守卫:巡检发 asset.drift,回漂移清单/diff 摘要。admin 门。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "{ok:true,drift,files,diff,...}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "drift op denied: 工程目录漂移处置(保底/清理/转 MR)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "drift guard 未接线", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/drift/patch": {
      post: {
        summary: "漂移补丁导出(入档保底)",
        description: "导出漂移补丁。issue#46:补丁含明文凭据=整段抑制,不给全文。admin 门。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "补丁内容(抑制时不含明文)", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "drift op denied: 漂移补丁导出(入档保底)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "drift guard 未接线", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/drift/propose": {
      post: {
        summary: "漂移转 MR(调 onPropose)",
        description: "漂移处置提议(进化票 + create_mr 六字段票面)。admin 门。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "提议结果", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "drift op denied: 漂移转 MR(调 onPropose)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "drift guard 未接线", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/logs/tail": {
      get: {
        summary: "daemon 日志尾行(daemon.log,出口脱敏)",
        description:
          "只读 tail:<stateDir>/daemon.log。游标形与 /v1/admin/ignored-files/tail 同形(tailText):offset=从尾部跳过的行数," +
          "windowed=文件超出 4MiB 尾部窗口(totalLines 只数窗口内行),limit 1..500(缺省 200)。" +
          "每行出进程前过出口脱敏收口(core redactSecrets/SecretVault#redact:已知凭据值 + 派生形式 + 特征规则),明文密钥绝不流出。" +
          "日志文件缺失 → 200 空窗(不 500)。admin 门与 ignored-files 同口径(#77:admin 全量,普通票 403)。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "limit", in: "query", description: "本窗行数(1..500,缺省 200)", schema: { type: "integer", default: 200, minimum: 1, maximum: 500 } },
          { name: "offset", in: "query", description: "从尾部跳过的行数(缺省 0)", schema: { type: "integer", default: 0, minimum: 0 } },
        ],
        responses: {
          "200": { description: "尾行窗口;lines 为出口脱敏后的行(见 schemas/TailWindow,path 恒为 daemon.log)", content: { "application/json": { schema: { $ref: "#/components/schemas/TailWindow" } } } },
          "403": { description: "logs tail denied: admin/legacy required(#77:普通票/foreign 一律 403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "405": { description: "method not allowed(GET required)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/trace": {
      get: {
        summary: "全链关联视图(五词链 + 出站环)",
        description:
          "issue#87 P0 A1:一条时间线串起 Event→Trigger→Ticket→Assignment→Report(+ledger)→出站(im_notify/effects)," +
          "从任一环节点顺藤摸瓜。数据源=auditBundle 同源(domain_events 按 subject 收口 + stage_history)+ trigger_msg / im_notify / effects 现成行,只读聚合零新表。" +
          "回包 {ticket, chain:[{kind,id,ts,summary,detail?}]},chain 按 ts 升序;kind=event/trigger/ticket/assignment/report/ledger/im_notify/effect。" +
          "回包整体过 vault.redact 出口脱敏。admin 门与 ignored-files 同口径(#77:聚合面对降权主体关闭,普通/降权票一律 403)。",
        security: [{ adminAuth: [] }],
        parameters: [{ name: "ticket", in: "query", required: true, description: "票 id", schema: { type: "string" } }],
        responses: {
          "200": {
            description: "{ticket, chain};chain 节点 detail 形制随 kind(trigger=来源、ticket=stage_history、ledger=归因、effect=队列行)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ticket", "chain"],
                  properties: {
                    ticket: { type: "object", description: "票面原始行" },
                    chain: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["kind", "id", "ts", "summary"],
                        properties: {
                          kind: { type: "string", enum: ["event", "trigger", "ticket", "assignment", "report", "ledger", "im_notify", "effect"] },
                          id: { type: "string", description: "环节点来源行 id(event=domain_events.id,im_notify=ticket:assignment)" },
                          ts: { type: "string", description: "ISO 时间;chain 按 ts 升序" },
                          summary: { type: "string", description: "一行摘要(长文本截断;出口脱敏)" },
                          detail: { type: "object", description: "环节点明细(出口脱敏)" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          "400": { description: "ticket required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "trace denied: admin/legacy required(#77 聚合面对降权主体关闭)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket: <id> {error}", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/usage/attrib": {
      get: {
        summary: "模型调用归因(usage_ledger 按环节)",
        description:
          "issue#87 P0 A2:一笔模型开销回答「花在哪个环节、什么目的」——purpose 直答(router/过滤/摘要/执行等),alias/class 为模型档位," +
          "gw_request_id ↔ turn(assignment) ↔ ticket ↔ purpose 全链可对。ticket 与 gw_request_id 至少给一个(都给=与条件)。" +
          "entries 为 usage_ledger 行:原始列 + 语义别名(turn=assignment、alias=票面 model_alias(无票行回退 model_id)、class=model_class、amount=cost)。" +
          "admin 门同口径;回包出口脱敏。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "ticket", in: "query", description: "按票过滤", schema: { type: "string" } },
          { name: "gw_request_id", in: "query", description: "按网关请求 id 过滤", schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "{entries:[{gw_request_id,turn,ticket,purpose,alias,user,class,channel,basis,amount,ts,tokens_in,tokens_out,...}]}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["entries"],
                  properties: {
                    entries: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["gw_request_id", "purpose", "basis", "amount"],
                        properties: {
                          gw_request_id: { type: "string" },
                          turn: { type: "string", nullable: true, description: "回合(=usage_ledger.assignment)" },
                          ticket: { type: "string", nullable: true },
                          purpose: { type: "string", nullable: true, description: "环节直答:router/过滤/摘要/执行…" },
                          alias: { type: "string", nullable: true, description: "票面 model_alias(无票行回退 model_id)" },
                          user: { type: "string", nullable: true },
                          class: { type: "string", nullable: true, description: "=model_class" },
                          channel: { type: "string", nullable: true },
                          basis: { type: "string", description: "settled / reported_external / unreported(两本账口径)" },
                          amount: { type: "number", description: "=cost(元)" },
                          tokens_in: { type: "integer", nullable: true },
                          tokens_out: { type: "integer", nullable: true },
                          status: { type: "string", nullable: true },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          "400": { description: "ticket or gw_request_id required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "usage attrib denied: admin/legacy required(#77 聚合面对降权主体关闭)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/effects": {
      get: {
        summary: "effect 队列面(出站/退避重试/失败态)",
        description:
          "issue#87 P0 C1:effects 表只读暴露——幂等出站、退避重试、失败态一眼可查(「消息到底发了没」)。" +
          "失败/重试行必带 retries 与 attempts(=effects.attempts 留痕,claim 每试 +1,含首试)与 last_error。" +
          "rows 按 id 降序(新→旧),limit 1..200(缺省 50)+ offset 分页,total 为过滤后总数。" +
          "target 出自载荷(ticketId/assignmentId/ref 首个命中);updated_at 恒 null(effects 无更新时间列,不加列)。admin 门同口径;payload/last_error 同过出口脱敏。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "status", in: "query", description: "按状态过滤(pending/running/done/failed)", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer", default: 50, minimum: 1, maximum: 200 } },
          { name: "offset", in: "query", schema: { type: "integer", default: 0, minimum: 0 } },
        ],
        responses: {
          "200": {
            description: "{rows:[{id,kind,target,status,retries,next_ts,last_error,updated_at,...}],total,limit,offset}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["rows", "total", "limit", "offset"],
                  properties: {
                    rows: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["id", "kind", "status", "retries", "next_ts"],
                        properties: {
                          id: { type: "integer" },
                          kind: { type: "string" },
                          target: { type: "string", nullable: true },
                          status: { type: "string", description: "pending/running/done/failed" },
                          retries: { type: "integer", description: "重试计数(=attempts 留痕,含首试);失败态必带" },
                          attempts: { type: "integer", description: "=retries 同值(effects.attempts 原名)" },
                          next_ts: { type: "string" },
                          last_error: { type: "string", nullable: true },
                          updated_at: { type: "string", nullable: true, description: "恒 null(effects 无更新时间列)" },
                          once_key: { type: "string", nullable: true },
                          payload: { type: "object", description: "载荷(出口脱敏)" },
                        },
                      },
                    },
                    total: { type: "integer" },
                    limit: { type: "integer" },
                    offset: { type: "integer" },
                  },
                },
              },
            },
          },
          "403": { description: "effects denied: admin/legacy required(#77 聚合面对降权主体关闭)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/plugin/reload": {
      post: {
        summary: "单插件热重载(开发期)",
        description: "issue#68:开发期单插件热重载口;daemon 侧回调由装配点注入,路由只做鉴权转发。name 缺失 400;重载面未接线 400。",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name"], properties: { name: { type: "string" } } } } } },
        responses: {
          "200": { description: "{ok:boolean}", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } } },
          "400": { description: "缺 name / reload 面未接线", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { description: "重载抛错(错误串截断 160 字符)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/plugin/{name}/{path}": {
      parameters: [
        { name: "name", in: "path", required: true, description: "插件名", schema: { type: "string" } },
        { name: "path", in: "path", required: true, description: "插件声明的入站路径(可含多段;api.http 挂载 /v1/plugin/<name>/<path>)", schema: { type: "string" } },
      ],
      get: {
        summary: "插件 HTTP 入站面(GET 型,如事件流)",
        description:
          "插件 api.http(权限 \"http\")声明的入站路由(webhook / SSE 等);方法与形制由插件自定,这里给 GET/POST 两个代表形。" +
          "#77:票面分级同其余面;鉴权闸内。未挂载的 name/path 落到 404。",
        responses: {
          "200": { description: "插件自定(GET 型可能为 text/event-stream)", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "no route / 未挂载的插件路径", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        summary: "插件 HTTP 入站面(POST 型,如 webhook)",
        description: "同 GET 型;入站 webhook(验签逻辑在插件内,如 HMAC)。请求体形制由插件自定。",
        requestBody: { content: { "application/json": { schema: { type: "object" } } } },
        responses: {
          "200": { description: "插件自定", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "no route / 未挂载的插件路径", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel": {
      get: {
        summary: "面板 HTML 壳",
        description: "任务流面板单页应用入口(零数据静态面,免鉴权;登录层在构建产物里)。数据面 /panel/* 在闸内。",
        security: [],
        responses: {
          "200": { description: "text/html(Vite 构建产物;未构建 503 指路)", content: { "text/html": { schema: { type: "string" } } } },
          "503": { description: "panel assets not built: pnpm --filter @cospi/webview build", content: { "text/plain": { schema: { type: "string" } } } },
        },
      },
    },
    "/panel/state": {
      get: {
        summary: "面板状态快照(JSON)",
        description: "#77 权限分级:admin/panel/legacy=全量读;chat=仅本人。?ticket= 指定票详情视角。",
        parameters: [{ name: "ticket", in: "query", description: "票 id(可选,详情视角)", schema: { type: "string" } }],
        responses: {
          "200": { description: "PanelState 快照(按 principal 出数据)", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { description: "状态构建失败 {error}", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/events": {
      get: {
        summary: "面板实时事件流(SSE)+ JSON 游标页",
        description:
          "text/event-stream 实时事件尾流(EventSource;cookie 换票见 /v1/auth)。#77:live 流仅 panel/admin/legacy(全量);chat 级 403。" +
          "Accept 不含 text/event-stream 时 406。issue#84 事件表「加载更多」:?since=<id>(已加载最早一条 id,不含)且非 event-stream Accept 时" +
          "切 JSON 游标页 {events,nextSince,eof},向更旧翻页(nextSince=下一页游标,无更多原样回带),limit 1..500(缺省 100);" +
          "游标页按 principal 收窄(§33.6:非 full 主体只回本人票事件)。SSE 与 406 语义不变。",
        parameters: [
          { name: "since", in: "query", description: "游标页模式:已加载最早一条事件 id(不含);缺省走 SSE", schema: { type: "integer" } },
          { name: "limit", in: "query", description: "游标页每页条数(1..500,缺省 100)", schema: { type: "integer", default: 100, minimum: 1, maximum: 500 } },
        ],
        responses: {
          "200": {
            description: "SSE 事件流(缺省)或 JSON 游标页(?since= 且非 event-stream Accept)",
            content: {
              "text/event-stream": { schema: { type: "string" } },
              "application/json": {
                schema: {
                  type: "object",
                  required: ["events", "nextSince", "eof"],
                  properties: {
                    events: { type: "array", items: { type: "object", description: "EventRow {id,ts,type,subject,data}" } },
                    nextSince: { type: "integer", description: "下一页游标(已加载最早一条 id;无更多原样回带)" },
                    eof: { type: "boolean" },
                  },
                },
              },
            },
          },
          "403": { description: "live event stream requires panel/admin scope(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "406": { description: "expected Accept: text/event-stream", content: { "text/plain": { schema: { type: "string" } } } },
        },
      },
    },
    "/panel/audit": {
      get: {
        summary: "审计包导出(一票全记录)",
        description: "auditBundle 按 ticket:<id> 收口(assignment/trigger 一并),禁混无关事件。#77:admin/legacy 全量;普通票仅本人票,他票 403。",
        parameters: [
          { name: "ticket", in: "query", required: true, schema: { type: "string" } },
          { name: "format", in: "query", description: "json=整包存档(缺省);jsonl=一行一记录流式", schema: { type: "string", enum: ["json", "jsonl"] } },
        ],
        responses: {
          "200": {
            description: "审计包:application/json 整包或 application/x-ndjson 流(format=jsonl),均带 attachment 文件名",
            content: {
              "application/json": { schema: { type: "object" } },
              "application/x-ndjson": { schema: { type: "string" } },
            },
          },
          "400": { description: "ticket=<id> required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "audit of foreign ticket(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket: <id>", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/ask": {
      post: {
        summary: "问一问:分析建票并当轮执行,结论回贴",
        description: "#96:#77 分权随行——以提问者 principal 取数,裁剪先于 prompt;越权诉求=结构化拒绝(refused=true,零模型调用);panel/worker 票面不派单 → 403。仅 POST(GET → 405)。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["text"], properties: { text: { type: "string", description: "问题文本" } } },
            },
          },
        },
        responses: {
          "200": {
            description: "{ticket_id,stage,refused?,conclusion?}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ticket_id", "stage"],
                  properties: {
                    ticket_id: { type: "string", description: "分析票 id(归属=提问者)" },
                    stage: { type: "string" },
                    refused: { type: "boolean", description: "越权结构化拒绝" },
                    conclusion: { type: "string", description: "结论(按提问者可见面裁剪)" },
                  },
                },
              },
            },
          },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/panel/report": {
      get: {
        summary: "终态报告文本(只读)",
        description: "#77:admin 全量、普通票仅本人、foreign 403;查无票 → 404 {error}。",
        parameters: [{ name: "ticket", in: "query", required: true, description: "票 id", schema: { type: "string" } }],
        responses: {
          "200": {
            description: "{ticket,text}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ticket", "text"],
                  properties: { ticket: { type: "string" }, text: { type: "string" } },
                },
              },
            },
          },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "{error}(查无票)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/drift": {
      get: {
        summary: "漂移视图(只读)",
        description: "#77:admin 全量、普通票仅本人、foreign 403;查无票 → 404 {error}。",
        parameters: [{ name: "ticket", in: "query", required: true, description: "票 id", schema: { type: "string" } }],
        responses: {
          "200": {
            description: "{ticket,diff,files}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ticket", "diff", "files"],
                  properties: { ticket: { type: "string" }, diff: { type: "string" }, files: { type: "array", items: { type: "object" } } },
                },
              },
            },
          },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "{error}(查无票)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/env": {
      get: {
        summary: "环境变量清单(残影/作用域/过期状态,secret 全打码)",
        description: "issue#101 env 面板面:GET=清单/残影/作用域/必填/过期状态(secret 全打码,值零明文)。写面 POST/DELETE 归 admin/legacy。",
        responses: {
          "200": {
            description: "EnvView(残影/打码,值零明文)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    entries: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          key: { type: "string" },
                          scope: { type: "string" },
                          required: { type: "boolean" },
                          secret: { type: "boolean" },
                          hint: { type: "string" },
                          expires: { type: "string", nullable: true },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      post: {
        summary: "设置环境变量(admin/legacy)",
        description: "issue#101:key 须为 <插件名>:<KEY>(scope 形)或旧全局形;value 必填(空密钥是静默故障);可选 expires(TTL/ISO,已过期拒);secret 类按声明打码。动作入 env.set 域事件(操作者+键名,不含值)。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["key", "value"],
                properties: {
                  key: { type: "string" },
                  value: { type: "string" },
                  expires: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "{ok, key, hint}" },
          "400": { description: "{error}:key 形错/空值/已过期 expires", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      delete: {
        summary: "删除环境变量(admin/legacy)",
        description: "issue#101:?key=<键> 删除。写面权限同 POST(admin/legacy,否则 403)。",
        parameters: [{ name: "key", in: "query", required: true, description: "要删除的键", schema: { type: "string" } }],
        responses: {
          "200": { description: "{ok: true}" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/panel/history": {
      get: {
        summary: "终态回溯检索(库内票行 ∪ GC 归档)",
        description:
          "issue#84 §6:按票 id 子串/时间窗/状态检索历史(库内票行 + GC 归档,只读聚合)。" +
          "?archive=<id> 切归档补丁全文模式(自校验读回)。#77:admin/panel/legacy 全量;普通票检索只出本人票(§33.6)," +
          "归档全文面归 full(普通票 403);归档查无 404 {error}。",
        parameters: [
          { name: "ticket", in: "query", description: "票 id 子串匹配", schema: { type: "string" } },
          { name: "stage", in: "query", description: "按状态过滤", schema: { type: "string" } },
          { name: "since", in: "query", description: "updated_ts 起(ISO 字符串比较)", schema: { type: "string" } },
          { name: "until", in: "query", description: "updated_ts 止(ISO 字符串比较)", schema: { type: "string" } },
          { name: "limit", in: "query", description: "返回条数(1..1000,缺省 200)", schema: { type: "integer", default: 200, minimum: 1, maximum: 1000 } },
          { name: "archive", in: "query", description: "归档 id:切补丁全文模式", schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "检索 {entries,total} / 归档全文 {ticket,diff,files:[{path,size,sha256}]}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    entries: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          title: { type: "string", nullable: true },
                          stage: { type: "string", nullable: true },
                          user: { type: "string", nullable: true },
                          channel: { type: "string", nullable: true },
                          created_ts: { type: "string", nullable: true },
                          updated_ts: { type: "string", nullable: true },
                          source: { type: "string", enum: ["db", "archive"] },
                          archived: { type: "boolean" },
                          report_length: { type: "integer" },
                        },
                      },
                    },
                    total: { type: "integer" },
                    ticket: { type: "string" },
                    diff: { type: "string", description: "归档补丁全文(archive 模式)" },
                    files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, size: { type: "integer" }, sha256: { type: "string" } } } },
                  },
                },
              },
            },
          },
          "403": { description: "archive of foreign ticket(归档全文面归 full)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no archived capture: <id> {error}", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "500": { description: "{error}(归档读回/检索失败)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/registry": {
      get: {
        summary: "注册盘点(cron/trigger/hook/channel)",
        description:
          "issue#84 §7:四类注册面只读聚合——cron(plugin_cron 持久面 + hook schedule)、trigger(trigger_queue 按来源×类型聚合)," +
          "hook(HOOK.md 声明 + 插件 events 权限)、channel(插件 channel 权限)。#77:配置面归 full(admin/panel/legacy);普通票 403。",
        responses: {
          "200": {
            description: "{cron[],triggers[],hooks[],channels[]}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["cron", "triggers", "hooks", "channels"],
                  properties: {
                    cron: { type: "array", items: { type: "object", properties: { name: { type: "string" }, plugin: { type: "string", nullable: true }, every_s: { type: "integer", nullable: true }, schedule: { type: "string", nullable: true }, next_ts: { type: "string", nullable: true }, source: { type: "string", enum: ["plugin", "hook", "scheduler"] } } } },
                    triggers: { type: "array", items: { type: "object", properties: { source: { type: "string" }, kind: { type: "string" }, counts: { type: "object", additionalProperties: { type: "integer" } }, last_ts: { type: "string", nullable: true }, last_verdict_by: { type: "string", nullable: true }, last_verdict: { type: "string", nullable: true } } } },
                    hooks: { type: "array", items: { type: "object", properties: { name: { type: "string" }, events: { type: "array", items: { type: "string" } }, schedule: { type: "string", nullable: true }, permissions: { type: "array", items: { type: "string" } }, active: { type: "boolean" }, source: { type: "string", enum: ["hook", "plugin"] } } } },
                    channels: { type: "array", items: { type: "object", properties: { name: { type: "string" }, module: { type: "string" }, transport: { type: "string", enum: ["local", "remote"] }, enabled: { type: "boolean" }, permissions: { type: "array", items: { type: "string" } } } } },
                  },
                },
              },
            },
          },
          "403": { description: "registry requires panel/admin scope(#77 降权主体 403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "500": { description: "{error}(注册面读取失败)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/otlp/config": {
      get: {
        summary: "OTLP 出库配置回显",
        description:
          "issue#87 A5:otlp.json 配置面板化——回显 endpoint/三流独立开关/interval_s/service_name;headers 只回键名(凭据值不出进程,脱敏红线)。" +
          "configured=文件存在且 endpoint 非空且 enabled≠false;parse_error 显式报告坏档。admin 门同口径(#77:聚合面对降权主体关闭)。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": {
            description: "{configured,config,header_keys,parse_error,effective:'restart',note}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["configured", "header_keys", "effective", "note"],
                  properties: {
                    configured: { type: "boolean" },
                    config: {
                      type: "object",
                      nullable: true,
                      properties: {
                        enabled: { type: "boolean" },
                        endpoint: { type: "string", description: "collector 根地址(不含 /v1 后缀)" },
                        service_name: { type: "string" },
                        interval_s: { type: "integer" },
                        traces: { type: "boolean" },
                        metrics: { type: "boolean" },
                        logs: { type: "boolean" },
                      },
                    },
                    header_keys: { type: "array", items: { type: "string" }, description: "自定义头键名;值不回显" },
                    parse_error: { type: "string", nullable: true },
                    effective: { type: "string", enum: ["restart"], description: "生效语义:daemon 启动时载入,改完重启生效" },
                    note: { type: "string" },
                  },
                },
              },
            },
          },
          "403": { description: "otlp config denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      put: {
        summary: "OTLP 出库配置写(落 otlp.json)",
        description:
          "issue#87 A5 敏感写口:外送端点=数据出口面,admin/legacy 专属。未给字段=沿用现值(合并语义,不清 headers);" +
          "endpoint 只接受 http(s) URL(fail-closed),interval_s 钳到 ≥10。落盘原子换(tmp+rename)并留 config.otlp 域事件审计。" +
          "生效语义=真:daemon 启动时载入 otlp.json,**保存后重启 daemon 生效**(回包明示,不静默假装已生效)。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["endpoint"],
                properties: {
                  endpoint: { type: "string", description: "collector 根地址(http/https URL)" },
                  enabled: { type: "boolean" },
                  traces: { type: "boolean", description: "三流独立开关" },
                  metrics: { type: "boolean" },
                  logs: { type: "boolean" },
                  interval_s: { type: "integer", minimum: 10 },
                  service_name: { type: "string" },
                  headers: { type: "object", additionalProperties: { type: "string" }, description: "整包替换(给了才换);值不回显" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "{ok:true, ...配置回显(同 GET)},effective='restart'", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / endpoint 非法 / interval_s 非法", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "otlp config write denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "405": { description: "GET/PUT required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/otlp/status": {
      get: {
        summary: "OTLP 三流出库状态(各自游标/发送状态)",
        description:
          "issue#87 A5:三流独立成败可视化——每流 enabled/游标水位/待出库积压/失败计数/最近成功/最近失败。" +
          "游标=出库水位(logs=domain_events 行 id,traces=stage_history id;issue#90 口径),metrics=累计口径无游标无积压(null 不是 0);" +
          "发送状态来自 daemon 每轮 flush 落的 otlp.status.json 侧车(best-effort,不影响 flush 语义)。admin 门同口径;回包出口脱敏。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": {
            description: "{configured,cursor,streams:{traces,metrics,logs}}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["configured", "cursor", "streams"],
                  properties: {
                    configured: { type: "boolean" },
                    cursor: { type: "object", properties: { ev: { type: "integer" }, tkt: { type: "integer" }, v: { type: "integer" } } },
                    streams: {
                      type: "object",
                      properties: {
                        traces: { $ref: "#/components/schemas/OtlpStreamStatus" },
                        metrics: { $ref: "#/components/schemas/OtlpStreamStatus" },
                        logs: { $ref: "#/components/schemas/OtlpStreamStatus" },
                      },
                    },
                  },
                },
              },
            },
          },
          "403": { description: "otlp status denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/usage/compare": {
      get: {
        summary: "用量趋势对比(两等长周期,本地自然日界)",
        description:
          "issue#87 B1:近 N 本地日对前 N 本地日(engine.dayCost/#95 同一本地零点日界),byDay/total/delta 逐 basis 分列——两本账不混算。" +
          "dims 分维对比(user/alias/purpose/class/channel):各键 × 口径给本期/上期/变化。alias=票面 model_alias(无票行回退 model_id)。admin 门同口径。",
        security: [{ adminAuth: [] }],
        parameters: [{ name: "days", in: "query", description: "每期天数(缺省 7,1..90)", schema: { type: "integer", default: 7, minimum: 1, maximum: 90 } }],
        responses: {
          "200": {
            description: "{days,cur:{start,end,byDay,total},prev:{...},delta,dims}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["days", "cur", "prev", "delta", "dims"],
                  properties: {
                    days: { type: "integer" },
                    cur: { $ref: "#/components/schemas/ComparePeriod" },
                    prev: { $ref: "#/components/schemas/ComparePeriod" },
                    delta: { type: "array", items: { type: "object" }, description: "cur−prev,逐 basis" },
                    dims: { type: "object", additionalProperties: { type: "array", items: { type: "object" } } },
                  },
                },
              },
            },
          },
          "403": { description: "usage compare denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/usage/recon": {
      get: {
        summary: "两本账对账视图(settled vs reported_external 逐日)",
        description:
          "issue#87 B2:逐日分列对照——rows 每日本账分列(settled/reported_external/other),diff=两账差额(只展示不并账不改账);" +
          "totals 合计同口径分列;recon_diffs=窗口内 recon.diff 域事件(超阈值留痕,禁止静默改账)。本地自然日界;admin 门同口径。",
        security: [{ adminAuth: [] }],
        parameters: [{ name: "days", in: "query", description: "近 N 本地日(缺省 7,1..90)", schema: { type: "integer", default: 7, minimum: 1, maximum: 90 } }],
        responses: {
          "200": {
            description: "{days,start,end,rows:[{day,settled,reported_external,other,diff}],totals,recon_diffs}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["days", "start", "end", "rows", "totals", "recon_diffs"],
                  properties: {
                    days: { type: "integer" },
                    start: { type: "string" },
                    end: { type: "string" },
                    rows: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["day", "diff"],
                        properties: {
                          day: { type: "string", description: "本地自然日 YYYY-MM-DD" },
                          settled: { type: "object", nullable: true },
                          reported_external: { type: "object", nullable: true },
                          other: { type: "array", items: { type: "object" }, description: "其余口径单列(unreported 等,不并账)" },
                          diff: { type: "number", description: "settled.cost − reported_external.cost(对照值,不并账)" },
                        },
                      },
                    },
                    totals: { type: "object" },
                    recon_diffs: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, ts: { type: "string" }, type: { type: "string" }, subject: { type: "string", nullable: true }, data: { type: "object", nullable: true } } } },
                  },
                },
              },
            },
          },
          "403": { description: "usage recon denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/search": {
      get: {
        summary: "全局搜索(票/事件/日志跨面检索)",
        description:
          "issue#87 C3:输入 id/关键词直达对应面——tickets 票(id/标题)、events 事件(type/subject/data)、logs 日志行(daemon.log 尾窗,带行号);" +
          "direct=精确命中票 id / 事件 id 时的直达提示(面板据此自动打开票详情/事件行)。大小写不敏感子串匹配,回包出口脱敏;admin 门同口径。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "q", in: "query", required: true, description: "关键词或 id", schema: { type: "string" } },
          { name: "limit", in: "query", description: "每类命中上限(缺省 20,1..100)", schema: { type: "integer", default: 20, minimum: 1, maximum: 100 } },
        ],
        responses: {
          "200": {
            description: "{q,tickets,events,logs:{lines:[{line,text}],windowed},direct}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["q", "tickets", "events", "logs", "direct"],
                  properties: {
                    q: { type: "string" },
                    tickets: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, stage: { type: "string" }, user: { type: "string", nullable: true }, updated_ts: { type: "string" } } } },
                    events: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, ts: { type: "string" }, type: { type: "string" }, subject: { type: "string", nullable: true }, data: { type: "object", nullable: true } } } },
                    logs: {
                      type: "object",
                      required: ["lines", "windowed"],
                      properties: {
                        lines: { type: "array", items: { type: "object", properties: { line: { type: "integer", description: "尾窗内行号(1-based)" }, text: { type: "string" } } } },
                        windowed: { type: "boolean", description: "daemon.log 超 4MiB 尾窗(行号为窗口内序号)" },
                      },
                    },
                    direct: {
                      type: "object",
                      nullable: true,
                      properties: { kind: { type: "string", enum: ["ticket", "event"] }, id: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
          "400": { description: "q required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "search denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/mcp": {
      post: {
        summary: "web MCP 工具面(agent 自控面板,JSON-RPC;issue#96 §3)",
        description:
          "MCP Streamable HTTP 子集:POST JSON-RPC 2.0(initialize / ping / tools/list / tools/call)," +
          "Accept 含 text/event-stream 时以 SSE 帧(event: message)回包,否则 application/json;通知(无 id 或 notifications/*)回 202 空体。" +
          "工具面=DESIGN §4.2 MCP 工具登记表,仅出登记清单内工具:" +
          "ticket_query(查票)/ usage_query(查账)/ event_query(查事件)/ registry_query(查注册面)/ effect_query(effect 队列只读)/ drift_inspect(触发漂移巡检)。" +
          "分权随 token(#77):admin/legacy 全量;普通票(chat/panel/worker)仅本人——票/账/事件/效果与 buildState 降权裁剪同口径," +
          "注册面为配置聚合面(与 /panel/registry 同源,无本人切面)归 admin/legacy,普通票 403;" +
          "写工具(drift_inspect)admin-only,非 admin 一律 403(isError 文本带 403)。" +
          "回包统一过 vault.redact 出口脱敏;未登记工具名一律 -32602。",
        security: [{ bearerAuth: [] }, { adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["jsonrpc", "method"],
                properties: {
                  jsonrpc: { type: "string", enum: ["2.0"] },
                  id: { type: ["integer", "string"], description: "省略=通知(回 202 空体)" },
                  method: { type: "string", enum: ["initialize", "ping", "tools/list", "tools/call", "notifications/initialized"] },
                  params: { type: "object", description: "tools/call:{name,arguments};initialize:{protocolVersion,clientInfo}" },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "JSON-RPC 响应({jsonrpc,id,result|error});Accept: text/event-stream 时为单帧 SSE",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    jsonrpc: { type: "string", enum: ["2.0"] },
                    id: { type: ["integer", "string", "null"] },
                    result: { type: "object", description: "tools/call:{content:[{type:text,text}],isError?}——回包文本过 vault.redact" },
                    error: { type: "object", properties: { code: { type: "integer" }, message: { type: "string" } } },
                  },
                },
              },
              "text/event-stream": { schema: { type: "string", description: "event: message\\ndata: <JSON-RPC 响应>\\n\\n" } },
            },
          },
          "202": { description: "通知已收(无回包)" },
          "400": { description: "parse error / invalid request(非 JSON-RPC;batch 不支持)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { description: "无/坏票面(鉴权闸;闸缺席时工具面自身 fail-closed 拒匿名)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "405": { description: "GET 仅收 Accept: text/event-stream;其余方法 POST required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      get: {
        summary: "web MCP SSE 通道(心跳)",
        description:
          "MCP Streamable HTTP GET 面:server→client SSE 通道。当前无服务端主动消息,只发心跳注释(: ping)保活;" +
          "非 text/event-stream 诉求回 405。鉴权同 POST 面。",
        security: [{ bearerAuth: [] }, { adminAuth: [] }],
        responses: {
          "200": { description: "text/event-stream 心跳流(注释帧 : cospi webmcp / : ping)", content: { "text/event-stream": { schema: { type: "string" } } } },
          "401": { description: "无/坏票面", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "405": { description: "GET 需要 Accept: text/event-stream", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description:
          "普通票面:Authorization: Bearer <token>(面板/SSE 可先 POST /v1/auth 换 cospi_token httpOnly cookie)。" +
          "票面三类:daemon.secret 共享票(legacy 受信内部面)、principals.json 具名票、OAuth 人票(JWT)。" +
          "#77 权限分级:普通票(chat/panel/worker)=仅本人资源(user/person 相符);他票资源(foreign)=403,查无=404;" +
          "worker 票面只到任务面(/v1/exec/* 与模型端点),/v1/admin/* 与插件管理面一律拒。",
      },
      adminAuth: {
        type: "http",
        scheme: "bearer",
        description:
          "admin 票面(#77:admin token=管理员,全量读写):daemon.secret 共享票(legacy)或 principals.json scope=admin 的具名票," +
          "同样走 Authorization: Bearer。普通票打 admin 门一律 403;foreign 资源 403(查无 404)。" +
          "票面管理(签发/轮换/作废)仅 admin,见 /v1/admin/tokens。",
      },
    },
    responses: {
      Forbidden: {
        description:
          "403 权限不足:{error} 信封。触发:admin 门拒(admin/legacy required)、非票主操作他票资源(#77 foreign=403)、敏感红线拒、伪造 executor/identity。",
        content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
      },
      NotFound: {
        description: "404 查无:{error} 信封。资源不存在或对该票不可见(#77:他票资源一律查无 404,不区分存在与否)。",
        content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
      },
    },
    schemas: {
      OtlpStreamStatus: {
        type: "object",
        required: ["enabled", "cursor", "pending", "failures"],
        properties: {
          enabled: { type: "boolean" },
          cursor: { type: "integer", nullable: true, description: "出库游标水位;metrics 累计口径无游标=null" },
          pending: { type: "integer", nullable: true, description: "待出库积压;metrics 无积压=null(不是 0)" },
          result: { type: "string", nullable: true, description: "最近一轮 flush 结果串(sent N … / error: …)" },
          failures: { type: "integer", description: "累计失败轮数" },
          last_success: { type: "string", nullable: true },
          last_error: { type: "string", nullable: true },
          last_ts: { type: "string", nullable: true },
        },
      },
      ComparePeriod: {
        type: "object",
        required: ["start", "end", "byDay", "total"],
        properties: {
          start: { type: "string" },
          end: { type: "string" },
          byDay: { type: "array", items: { type: "object" }, description: "[{day,basis,calls,tokens_in,tokens_out,cost}] 逐 basis 分列" },
          total: { type: "array", items: { type: "object" }, description: "[{basis,calls,tokens_in,tokens_out,cost}] 逐 basis 分列" },
        },
      },
      Error: {
        type: "object",
        required: ["error"],
        properties: { error: { type: "string" } },
        description: "统一错误信封(个别口带 ok:false 或 hint 字段,见各口描述)",
      },
      TailWindow: {
        type: "object",
        required: ["path", "lines", "totalLines", "nextOffset", "eof", "windowed"],
        properties: {
          path: { type: "string", description: "被读文件的逻辑名;daemon 日志恒为 daemon.log" },
          lines: { type: "array", items: { type: "string" }, description: "本窗行(旧→新);/v1/admin/logs/tail 的行为出口脱敏后的文本" },
          totalLines: { type: "integer", description: "窗口内总行数(windowed=true 时不含被截掉的头部)" },
          nextOffset: { type: "integer", description: "下一请求的 offset(已从尾部消费的行数)" },
          eof: { type: "boolean", description: "本窗是否已到文件/窗口头部" },
          windowed: { type: "boolean", description: "文件是否超出 4MiB 尾部窗口(totalLines 只数窗口内行)" },
        },
      },
    },
  },
};
