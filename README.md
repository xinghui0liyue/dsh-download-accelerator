# dsh-download-accelerator

DSH 的下载加速管理器：**测速选线 → 多连接分段下载 → 断点续传 → sha256 校验 → 失败换线**，跑完把结果作为通知投回发起它的会话。

- 默认线路表：直连 + 公共镜像（GitHub → ghproxy / raw → jsDelivr / HF → hf-mirror / PyPI → 清华、阿里云 / npm → npmmirror）。
- 本机加速器（clash、Watt Toolkit、UU……）由你自己决定要不要列进配置：默认空、不扫描；用 `node tools/init.mjs` 问答式添加。
- `allowAcceleratorStart` 默认 **false**：只测已在运行的线路，不会去启动任何加速器。打开后才会按配置的启动命令尝试启动（GUI 型启动可能弹窗，要 UAC 的仍会弹 UAC）。

## 背景

写这个插件之前，这些东西都是一趟一趟手工试出来的：

- **下大模型**：Ollama 安装包 2012MB，直连时快时慢 → 拆成小块分片下；有一块因为镜像回了 200 全文件响应，被写成 218MB 的坏块、sha256 不符 → 改成只认 206 + Content-Range，坏的只重下那一块。qwen2.5:7b 的 4.47GB GGUF 也是从镜像拉的。
- **下 Godot 4.8**：GitHub 直连 connection reset → 换 ghproxy.net 加 16 并发分段，67MB 编辑器 4 分 19 秒下完；1.29GB 导出模板分片长度不符 → 断 → 断点续传补剩下 470MB，前后约 1 小时才合并好。
- **下评测数据集**：HF 直连超时 → hf-mirror 429 → 通了只有 70KB/s → 16 并发分段下 277MB 的 B01；B11 的 GitHub raw 超时 → 换 jsdelivr；B14 的 datasets-server 不通 → 下 parquet 自己转；pyarrow 的 wheel 在清华 PyPI 只有 20–30KB/s → curl 续传下完本地装。
- **装 pip 包**：bitsandbytes 44.3MB，官方 PyPI 上 8 分钟一动不动 → 换阿里云镜像约 500KB/s 下完。
- **看着没反应**：常常进程还挂着、连接其实已经断了（下载停在某个分段，日志不再前进）→ 得去看日志、发现不涨了，再手动换连接重来。
- **本机加速器各有各的脾气**：clash.meta 开 7890 是通用 HTTP 代理，什么域名都能带；Watt Toolkit 是 hosts + 本地反代，只对它名单里的域名（Steam、Twitch 等）生效，还会让「直连」撞上自签证书；UU 是驱动层，只加速 Steam 自己，别的程序借不到。

每次都要：挨个源试、量速度、分段并发、断点续传、校验 sha256、坏了重下、换线路。这个插件就是把这套流程做成工具：`net_lines` 先测速选线，`net_download` 后台下载、失败换线、跑完通知会话。

## 两个工具

| 工具 | 干什么 |
|---|---|
| `net_lines` | 给一个 URL：列出全部候选线路（直连 / 公共镜像 / 已运行且适用的本机代理），每条取一小段（默认 1MB）测速，报通不通、速度、总大小、最快是哪条；同时列出本机加速器的状态（运行中/未运行、只对哪些域名生效）。用户问「本机有没有能加速 xxx 的东西」时也用它。 |
| `net_download` | 下载文件。**调用后立刻返回**（不等下载）：后台 runner 跑「测速选线 → 分段下载 → 校验 → 写通知」，结束时把结果作为一条 user 消息投回当前会话；运行中的进度显示在输入框下方的「🐟 下载 N 个运行中」条里（同源路由 `/download-accelerator/state`）。 |

`net_download` 参数：`url`（必填）、`out`（保存路径；默认放配置的下载目录 + URL 文件名）、`sha256`（给了就校验）、`line`（指定线路 id）、`concurrency`、`timeoutSec`、`label`、`note`。

## 脚本

### 测速：`tools/probe-lines.mjs`

```
node tools/probe-lines.mjs <url> [--times N] [--id a,b] [--no-direct] [--timeout ms] [--bytes N] [--config path] [--out file]
```

给一个网址，逐条测「直连 + 配置里的 proxy 型加速器线路」：每条取一小段（默认 1MB、超时 8 秒）看通不通、多少 KB/s，最后打一张汇总。

- 线路、端口、socks 还是 http、启动命令都从配置读（默认 `$DSH_HOME/download-accelerator/config.json`，`--config` 可换）；脚本里不写死本机路径、线路名或网址，放哪台机器都能用。
- `allowAcceleratorStart` 为 true 时才会启动未运行的线路（启动 → 等端口就绪 → 测速 → 停掉本次启动的）；为 false 时未运行的标「跳过」，只测已在运行的。原本就在运行的线路不动。
- 用法例：`node tools/probe-lines.mjs https://yyg2.app/ --times 3`。分钟级的活，用 `run_long_task` 跑，别干等。

**它只验证「本地链路能不能连通到目标网址」**——HTTP 通得了不代表页面能用：

- hosts 型（Watt Toolkit）只对它名单里的域名生效，域名不在名单里就管不到（要先把域名加进它的名单）；这种线路测出来「没加速」是正常的。
- driver 型（UU）只加速它管的那个程序，别的程序借不到，脚本也测不到。
- 站点自己挡脚本时也会「不通」：gitgud.io 各条线路（含直连）全回 403，页面是 Cloudflare 的拦截页，带 Chrome 的 UA 也一样；换真浏览器走 shadowquic 打开就正常了。所以全 403 时先别判线路死了，用浏览器试一次。

### 让浏览器走某条线路（快捷方式）

每条 proxy 线路都能拉一个「浏览器走它」的快捷方式：桌面双击 → 端口没起就先起加速器（可见的控制台窗口，关掉窗口即停）→ 关掉旧浏览器 → 带 `--proxy-server=socks5://127.0.0.1:4080`（http 线路用 `http://127.0.0.1:<port>`）重新启动。

## 默认镜像线路

| id | 命中域名 | 改写 |
|---|---|---|
| `ghproxy` | github.com / codeload.github.com / objects.githubusercontent.com / raw.githubusercontent.com | `https://ghproxy.net/<原 URL>` |
| `jsdelivr` | raw.githubusercontent.com | `https://cdn.jsdelivr.net/gh/<owner>/<repo>@<ref>/<path>` |
| `hf-mirror` | huggingface.co / cdn-lfs*.huggingface.co / hf.co | 换成 `hf-mirror.com`（路径不变） |
| `tuna-pypi` | files.pythonhosted.org | 换成 `pypi.tuna.tsinghua.edu.cn` |
| `aliyun-pypi` | files.pythonhosted.org | 换成 `mirrors.aliyun.com/pypi/...` |
| `npmmirror` | registry.npmjs.org | 换成 `registry.npmmirror.com` |

`config.json` 的 `lines.disabledMirrors: ["jsdelivr"]` 可以单独关掉某条。

## 安装

1. 放进本地 bundle 并挂进 profile（`profiles\desktop\package.json` 的 `dependencies` + `dsh.profile.bundles` 各加一项 `dsh-download-accelerator`，`node_modules` 里建 junction 指向本目录）。
2. 配置 `$DSH_HOME/download-accelerator/config.json`（拷 `config/config.example.json`，去掉注释即可）。
3. 重启 DSH。
4. （可选）`node tools/init.mjs` 问答式把本机加速器列进配置。

## 配置（`$DSH_HOME/download-accelerator/config.json`，热读，支持注释）

```jsonc
{
  "enabled": true,
  "allowAcceleratorStart": false,     // 是否允许按配置启动未运行的加速器（默认 false）
  "lines": {
    "direct": true, "mirrors": true, "disabledMirrors": [],
    "probeBytes": 1048576, "probeTimeoutMs": 8000, "maxAttempts": 2
  },
  "accelerators": [],                 // 默认空，不扫描
  "download": { "dir": "", "concurrency": 8, "chunkSizeMB": 4, "retries": 2, "requestTimeoutMs": 30000, "timeoutMs": 1800000 },
  "notify": { "pollMs": 3000, "dir": "" },
  "tools": { "enabled": true },
  "ui": { "enabled": true }
}
```

### 加速器条目（`accelerators`）

```jsonc
{
  "id": "clash",
  "name": "clash.meta",
  "type": "proxy",                      // proxy=本地代理端口（可当一条线路） / hosts=hosts+反代域名型 / driver=驱动型（只能看状态）
  "port": 7890,
  "socks": false,                       // true = 该端口是 socks5（无认证）；默认 false = HTTP 代理
  "procs": ["clash.meta-windows-386.exe"], // 可选：运行状态还要求进程在（多个客户端共用一个端口时用）
  "command": "D:\\path\\clash.meta.cmd",
  "appliesTo": ["*"],                   // 适用域名；"*"=全部
  "note": "本地 HTTP 代理"
}
```

- `proxy`：`appliesTo` 命中的 URL 会多一条 `accel:<id>` 线路（走 `http://127.0.0.1:<port>` 代理；https 走 CONNECT 隧道）。`socks: true` 时走 `socks5://127.0.0.1:<port>`（标准无认证 SOCKS5，域名交给代理解析）。配了 `procs` 时，「运行中」= 端口在听 且 进程在。
- `hosts`：对名单内域名「直连 = 走它」；状态里会显示进程在不在 + hosts 条目有没有生效。配 `procs: ["Steam++.exe"]`。
- `driver`：只加速特定程序（如 UU 只对 Steam）；只能看状态，借不到。
- 自动启动（`allowAcceleratorStart: true`）：只尝试「未运行 + appliesTo 命中」的 `proxy` 型；启动后等端口就绪（`startWaitSec`，默认 20 秒）再测速；没帮上忙或下载失败 → 停掉本次启动的那个进程（不是本次启动的不动）。

## 通知与状态

- 任务目录：`$DSH_HOME/download-accelerator/tasks/{jobs,running,logs,pending}`。
- 成功的通知：`[下载完成] …`（给文件路径、大小、线路、平均速度、sha256、备注）；失败：`[下载结束] … 其中 N 个未成功` + 原因 + 日志尾 + 日志路径。
- runner 被强杀/随 DSH 重启消失时，通知轮询器会扫 `running/` 补一条 `中断` 通知。
- 会话忙时用 `steer` 插话，空闲时用 `followup`。

## 边界与安全

- 安装向导**不自动扫描**：先问「要不要把本机加速器列进去」，你同意了才问「允许扫描吗」；否则你自己报路径。
- 启动加速器默认关闭；打开后，带 GUI 的（Watt Toolkit / UU）可能弹主窗口，需要管理员权限的（UAC）仍会弹 UAC —— 这两类没法静默。
- 没配置的加速器一律不碰；执行过的系统命令只有 `tasklist`（读进程列表）、`taskkill`（只杀自己启动的加速器 pid 树）。
- 本插件不修改系统代理、不改 hosts、不写注册表。

## 自测与结构

`node test/run.mjs`（62 项：镜像改写、候选线路、测速、分段下载、续传、sha 校验、单流回退、加速器状态、通知文案、通知投递、状态路由、工具与 runner 端到端）。

```
lib/index.js        插件入口：挂两个工具、起通知轮询、注册状态路由
lib/client.js       浏览器半侧：输入框下方的运行中下载条
src/config.mjs      配置（热读、注释、默认值）
src/lines.mjs       默认镜像表 + 候选线路
src/http.mjs        GET + 可选 HTTP 代理（含 CONNECT 隧道）
src/probe.mjs       线路测速
src/accelerators.mjs 加速器状态检测 + 可选启动
src/download.mjs    分段下载核心
src/jobs.mjs        任务目录 / job 文件 / 拉起 runner
src/runner.mjs      脱离进程的下载 runner
src/notify.mjs      完成通知轮询 + 状态路由
src/tools.mjs       net_lines / net_download 定义
tools/init.mjs      安装向导（问答式）
tools/probe-lines.mjs 命令行线路测速：node tools/probe-lines.mjs <url> [--times N] [--id a,b]（读配置；allowAcceleratorStart=true 才会启动未运行的线路）
```
