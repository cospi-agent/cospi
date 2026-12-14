/**
 * 密钥不落盘(§49):配置里的 `"env:VAR"` 字符串在加载时解析为 `process.env[VAR]`——
 * gw.json 的 key、extensions.json 的 token/secret、oauth.json 的 secret 都走这一约定。
 * fail-closed:变量缺失=加载即拒(空密钥是静默故障,响亮失败才是对的)。
 * 解析深度=全结构递归(对象/数组);非 env: 前缀的字符串原样通过。
 */
export declare function resolveSecrets<T>(value: T): T;
/** 明文探测(doctor 用):配置文本里是否存在不走 env: 的疑似密钥字段。 */
export declare function hasInlineSecrets(cfg: unknown, fields?: string[]): boolean;
