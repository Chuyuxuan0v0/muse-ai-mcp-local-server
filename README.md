# Muse AI Local MCP Server

一个运行在你自己电脑上的**本地项目访问适配服务**：让云端 AI 助手（Muse / 大肥鱼）通过 **Tailscale / Headscale 私有网络（WireGuard 加密隧道）** 安全地读取、搜索、修改你本地的项目代码，并按需执行 Shell 命令——而不需要把代码上传到任何第三方服务器，也不需要把本地端口暴露到公网。

> 它不是标准 MCP（Model Context Protocol）服务器，而是一个为 AI 助手定制的轻量 HTTP 服务：接口简单、零依赖、权限可控，控制台里一切可见、可关、可轮换。

## 它解决什么问题

云端 AI 助手默认碰不到你电脑上的代码。常见做法要么把代码贴进聊天，要么开一个公网隧道把本地服务暴露出去——前者低效，后者危险。

本服务的思路是：**只走私有网络，只给最小权限，随时可收回。**

```
┌─────────────────┐   WireGuard 加密隧道    ┌──────────────────────────────┐
│  云端 AI 助手     │  (Tailscale / Headscale) │  你的电脑                      │
│  (100.64.0.1)   │ ───────────────────────▶ │  本服务 API (100.64.0.2:18787) │
└─────────────────┘   点对点直连，数据不经    │    ├─ /list /read /grep  只读   │
                      协调服务器转发          │    ├─ /write /exec      双 token│
                                             │    └─ 控制台 127.0.0.1:18788    │
                                             │         (仅本机浏览器可开)        │
                                             └──────────────────────────────┘
```

![私有网络连接时序：协调服务器只牵线，WireGuard 点对点加密直连，打洞失败时经 DERP 中继（仍端到端加密）](docs/architecture.png)

- **协调与数据分离**：Tailscale / 自建 Headscale 只负责节点发现与密钥分发；项目数据走 WireGuard 点对点加密隧道，不经过协调服务器。即使打洞失败走 DERP 中继，内容依然是加密的。
- **不依赖官方账号**：既可以用官方 Tailscale，也可以用自建 Headscale 协调服务器，客户端用预授权密钥入网即可。

## 核心特性

- **零外部依赖**：纯 Node.js 原生模块实现（Node.js >= 20），无需 `npm install`，开箱即用。
- **简单明确的 HTTP 协议**：
  - 只读：`GET /list`、`GET /read?path=...`、`GET /grep?q=...`（请求头 `x-token`）
  - 写入/执行：`POST /write`、`POST /exec`（请求头 `x-token` + `x-write-token` 双重鉴权）
- **网络与文件双重隔离**：
  - API 仅绑定 Tailscale 私有网卡地址（`100.64.0.0/10`），不监听局域网与公网。
  - 网页控制台仅绑定 `127.0.0.1`，只有本机浏览器能打开。
  - 文件访问被限制在当前挂载的项目目录内：自动拦截路径穿越、符号链接跳出目录，以及 `.env`、密钥、证书、凭据等敏感文件。
- **权限热开关与 Token 轮换**：`/write`、`/exec` 可在控制台实时开关；只读/写入 Token 一键轮换，旧 Token 立即失效。Token 每次启动随机生成，不落盘。
- **项目目录热切换**：在控制台浏览、添加、切换要挂载给 AI 的项目目录，持久化保存在 `data/workspaces.json`，下次启动自动恢复。
- **临时外部只读白名单**：不切换主目录、不开启 `/exec`，也能临时放行某个外部文件/目录（如桌面上的一份需求文档）供只读访问，随时移除收回，严格禁止写入。
- **实时可视化控制台（SSE 推送）**：亮/暗双主题、一屏布局；请求统计、访问日志、Shell 执行日志（流式 stdout/stderr、退出码、耗时、可手动中止）实时可见。
- **结构化日志落盘**：终端彩色输出 + 按天写入 `logs/YYYY-MM-DD.log` 与 `logs/YYYY-MM-DD.jsonl`。
- **Shell 执行**：Windows 下优先使用 PowerShell 7（`pwsh.exe`），未安装时回退 Windows PowerShell 5.1；命令工作目录为当前挂载项目。

## 快速启动

前置条件：本机已安装 Tailscale 客户端并加入你的私有网络（官方 Tailscale 或自建 Headscale 均可），Node.js >= 20。

```powershell
git clone https://github.com/Chuyuxuan0v0/muse-ai-mcp-local-server.git
cd muse-ai-mcp-local-server
node src/index.mjs --root "D:\CodeProject\你的项目" --port 18787 --dashboard-port 18788
```

或使用配置文件（推荐常驻使用）：复制 `config.example.json` 为 `config.json` 并修改默认目录与端口，然后：

```powershell
pnpm start
# 或 npm start
```

启动后：

1. 在本机浏览器打开控制台 `http://127.0.0.1:18788`；
2. 点「一键复制给大肥鱼」，把连接信息（API 地址 + 项目 + Token）发给你的 AI 助手；
3. 助手即可通过私有网络访问该项目。用完关掉服务或轮换 Token，访问立即失效。

> 端口可自由选择；示例使用 18787/18788 是为了避开常见端口占用。API 端口需与你的私有网络 ACL 放行规则一致（例如只允许助手节点访问本机该端口）。

## 配置说明

配置优先级（高 → 低）：命令行参数 > 环境变量 > `config.local.json` > `config.json` > 内置默认值。

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `root` | `string` | 当前工作目录 | 启动时默认挂载的项目根目录（控制台可热切换） |
| `port` | `number` | `8787` | API 服务监听端口 |
| `dashboardPort` | `number` | `port + 1` | 控制台监听端口 |
| `dashboardHost` | `string` | `"127.0.0.1"` | 控制台监听地址，建议保持仅本机 |
| `bind` | `string` | `""`（自动识别） | API 绑定网卡 IP；留空自动查找 Tailscale 网卡（`100.64.0.0/10`） |
| `writeEnabled` | `boolean` | `true` | 是否允许 `/write`（控制台可热开关） |
| `execEnabled` | `boolean` | `true` | 是否允许 `/exec`（控制台可热开关） |

命令行参数：`--root`、`--port`、`--dashboard-port`、`--dashboard-host`、`--bind`、`--write`、`--exec`。
环境变量：`PROJECT_ROOT`、`PORT`、`DASHBOARD_PORT`、`DASHBOARD_HOST`、`BIND`、`WRITE_ENABLED`、`EXEC_ENABLED`。

## 安全模型

- **最小暴露**：API 只绑私有网卡，控制台只绑回环地址；公网与局域网均不可达。
- **双 Token 分级**：只读与写入/执行分离，泄露只读 Token 也写不了文件、跑不了命令。
- **目录沙箱**：所有文件操作被限制在挂载目录内（白名单只读除外），路径穿越与符号链接逃逸被拦截，敏感文件默认拒绝读取。
- **随时收回**：关开关、轮换 Token、停服务，任一动作立即切断访问；Token 不落盘，重启即失效。
- **全程可见**：每一次请求与命令执行都进控制台日志并落盘，事后可审计。

请注意：开启 `/exec` 等于允许 AI 在你的电脑上执行命令。请只在你信任的私有网络与助手场景下开启，并配合 ACL 把访问范围限制到助手节点与本服务端口。

## 友情链接

- [LINUX DO](https://linux.do/) — 新的理想型社区

## 许可证

[MIT](LICENSE)
