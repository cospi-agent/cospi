# Windows 部署与 PATH 治理(issue#79)

> **置顶告诫:一台机器只装一个 node 管理器。** MSI + winget + nvm-windows + fnm 混装必乱(各家各插一条 PATH);
> cospi 不自造 node 路径配置项——正解是 **收口 PATH + 报告真相 + 钉版本锚**,不是再写一个指向 node 的配置。

`npx 启动的 CLI 无法自选 node`:node 就是启动它的那个进程。所以 PATH 乱 → 装到一半翻车;
`cospi doctor` 的第一节就是**node 解析真相**(只读、零修复动作:不改 PATH、不卸载任何 node)。

## 1. 推荐装法:mise 一锤定音(备选 fnm)

```powershell
winget install jdx.mise                      # Windows 原生(2026 实查最优)
# PowerShell 激活(mise 官方一行,写进 $PROFILE):
Invoke-Expression "$(mise activate pwsh)"
mise use node                                # 读工程 .node-version(create 产物=23,engines >=23.6 同源)
mise lock                                    # 锁校验和(可复现)
```

备选 fnm(`winget install Schniz.fnm`,同样认 `.node-version`,cd 自动切);
**nvm-windows 不推荐新装**(多版本切换靠改 PATH,正是本页要治的病根);asdf 插件形不支持原生 Windows(备忘)。

## 2. PATH 三板斧排雷

```powershell
where node                                   # 全部命中 + 解析顺序(首个=赢家)
Get-Command node -All                        # 等价且更详(含来源)
# 幽灵 stub 处置:设置 → 应用 → 高级应用设置 → 应用执行别名 → 关掉 node.exe / npm.exe
```

`cospi doctor` 把三件事自动化:`process.execPath`(实际运行的 node 绝对路径)+ `process.version` + engines 判定,
多命中逐条列出谁赢,命中含 `WindowsApps` 即点名幽灵 stub 与处置。

## 3. 病症对照表

| 病症 | 病根 | 处置 |
| --- | --- | --- |
| 跑 node 弹「打开方式」窗、终端直接关 | WindowsApps 应用执行别名 stub(Microsoft Store 幽灵) | 关应用执行别名(上节);或删 `%LOCALAPPDATA%\Microsoft\WindowsApps\node.exe` |
| `node -v` 与预期不符 | 多命中叠罗汉,解析顺序里别家赢了 | `where node` 看顺序;留一家(推荐 mise),从 PATH 移除其余 |
| `npm 不是内部或外部命令` | `C:\Program Files\nodejs` 不在 PATH | 重装官方 MSI 勾「加入 PATH」,或 mise 装的 node 自带 npm |
| `cospi: 无法加载文件…禁止运行脚本` | PowerShell 执行策略 | `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` |

## 4. 服务形态

launchd/systemd 单元已钉 `process.execPath` **绝对路径**(不依赖 PATH,PATH 乱也不影响服务);
Windows 服务注册后置(现 `cospi service install|uninstall` 仅 macOS/Linux 形态),届时同样钉绝对路径。
