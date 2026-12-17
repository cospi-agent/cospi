# Windows deployment & PATH hygiene (issue#79)

> **Top warning: install exactly one node manager per machine.** Mixing MSI + winget + nvm-windows + fnm
> is always a mess (each inserts its own PATH entry). cospi never invents a node-path setting — the right
> move is **constrain PATH + report the truth + pin a version anchor**, not another config pointing at node.

`A CLI started via npx cannot choose its node`: the node is the process that launched it. So a messy PATH
means an install falls over halfway. The first section of `cospi doctor` is the **node resolution truth**
(read-only, zero repair actions: it never touches your PATH and never uninstalls anything).

## 1. Recommended: mise (fnm as the fallback)

```powershell
winget install jdx.mise                      # native Windows support (2026 field check winner)
# activation line for PowerShell, put it in $PROFILE:
Invoke-Expression "$(mise activate pwsh)"
mise use node                                # reads the project's .node-version (= 23, same source as engines >=23.6)
mise lock                                    # pin checksums (reproducible)
```

Fallback: fnm (`winget install Schniz.fnm`, also honors `.node-version`, auto-switches on cd).
**nvm-windows is not recommended for new installs** (its version switching edits PATH — the very disease
this page treats). asdf plugins have no native Windows form (memo only).

## 2. PATH triage in three commands

```powershell
where node                                   # every hit + resolution order (first one wins)
Get-Command node -All                        # same, richer (includes source)
# ghost stub: Settings → Apps → Advanced app settings → App execution aliases → turn off node.exe / npm.exe
```

`cospi doctor` automates all three: `process.execPath` (absolute path of the running node) + `process.version`
+ engines verdict, lists every hit with the winner first, and calls out any `WindowsApps` hit as a ghost stub
with the exact remedy.

## 3. Symptom table

| Symptom | Root cause | Remedy |
| --- | --- | --- |
| Running node opens a "How do you want to open this?" dialog, terminal dies | WindowsApps app-execution-alias stub (Microsoft Store ghost) | disable the alias (above); or delete `%LOCALAPPDATA%\Microsoft\WindowsApps\node.exe` |
| `node -v` shows something unexpected | stacked managers, another entry wins the order | `where node` to see the order; keep one (mise recommended), remove the rest from PATH |
| `'npm' is not recognized` | `C:\Program Files\nodejs` is not on PATH | reinstall the official MSI with "Add to PATH" checked; or use node from mise (ships npm) |
| `cospi : running scripts is disabled on this system` | PowerShell execution policy | `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` |

## 4. Service form

The launchd/systemd units pin `process.execPath` as an **absolute path** (they do not depend on PATH, so a
messy PATH cannot break the service). Windows service registration is postponed (today `cospi service
install|uninstall` covers macOS/Linux only); when it lands it will pin the absolute path the same way.
