# Muse AI Local MCP Server

面向 AI 助手（大肥鱼）的本地项目访问与 Shell 执行服务（基于 Tailscale 私有网络），提供工程化日志落盘、动态 Token 管理、权限热开关、项目目录热切换以及本地实时可视化控制台（Dashboard）。

## 核心特性

- **零外部依赖**：纯 Node.js 原生模块实现（需要 Node.js >= 20），无需 `npm install`，开箱即用。
- **完全兼容大肥鱼现有协议**：
  - `GET /list`、`GET /read?path=...`、`GET /grep?q=...`（`x-token` 鉴权）
  - `POST /write`、`POST /exec`（`x-token` + `x-write-token` 双重鉴权）
- **网络与文件安全隔离**：
  - API 服务仅绑定 Tailscale 私有网卡（`100.64.0.0/10`），不暴露给局域网/公网。
  - 网页控制台仅绑定 `127.0.0.1`（默认端口 `8788`），仅本机浏览器可访问。
  - 自动拦截路径穿越、符号链接跳出目录，以及 `.env`、密钥、证书、凭据等敏感文件。
- **HTML 实时可视化控制台（SSE 推送）**：
  - 一键复制发给大肥鱼的连接模板（地址 + 项目 + Token + 已放行的外部只读路径）。
  - 一键轮换只读/写入 Token（旧 Token 立即失效），实时开关 `/write` 与 `/exec` 权限。
  - 在网页中直接浏览、添加、热切换项目目录（持久化保存在 `data/workspaces.json`）。
  - **临时外部只读白名单**：在不切换主目录、不开启 `/exec` 的前提下，临时放行指定外部文件或目录（如桌面某个文件）供 `/read?path=绝对路径` 读取，支持一键浏览桌面文件、随时移除收回权限，且严格禁止写入。
  - **Shell 执行日志实时终端**：流式查看 `stdout` / `stderr`、退出码、耗时，并支持手动中止运行中的命令。
- **结构化日志落盘**：终端彩色输出 + 自动按天写入 `logs/YYYY-MM-DD.log` 和 `logs/YYYY-MM-DD.jsonl`。

## 快速启动

### 方式一：命令行直接启动（兼容原脚本参数）

```powershell
cd D:\CodeProject\muse-ai-mcp-local-server
node src/index.mjs "D:\CodeProject\你的项目" 8787
```

或使用命名参数：

```powershell
node src/index.mjs --root "D:\CodeProject\你的项目" --port 8787 --dashboard-port 8788
```

### 方式二：使用 PowerShell 启动脚本

```powershell
.\start.ps1 -Root "D:\CodeProject\你的项目" -Port 8787 -DashboardPort 8788
```

### 方式三：配置文件启动（推荐常驻使用）

复制 `config.example.json` 为 `config.json`（或 `config.local.json`）并修改默认目录与端口，之后直接运行：

```powershell
pnpm start
# 或 npm start
```

> 启动后在浏览器打开控制台地址（例如 `http://127.0.0.1:8788` 或你在配置中设置的 `dashboardPort`）即可进入实时控制台。

## 配置说明

### 配置优先级（高 → 低）

1. **命令行参数**：`--root`、`--port`、`--dashboard-port`、`--dashboard-host`、`--bind`、`--write`、`--exec`
2. **环境变量**：`PROJECT_ROOT`、`PORT`、`DASHBOARD_PORT`、`DASHBOARD_HOST`、`BIND`、`WRITE_ENABLED`、`EXEC_ENABLED`
3. **`config.local.json`**：本地私有覆盖配置（已加入 `.gitignore`，不会提交到 Git）
4. **`config.json`**：项目根目录默认配置文件
5. **内置默认值**

### 配置项详解

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `root` | `string` | 当前工作目录 | 启动时默认挂载给大肥鱼的项目根目录（支持在控制台随时热切换） |
| `port` | `number` | `8787` | Tailscale API 服务监听端口（供大肥鱼访问 `/list` `/read` `/grep` `/write` `/exec`） |
| `dashboardPort` | `number` | `port + 1`（默认 `8788`） | 本地 HTML 实时控制台监听端口 |
| `dashboardHost` | `string` | `"127.0.0.1"` | 控制台监听地址，建议保持 `127.0.0.1` 仅限本机浏览器访问，不暴露到网络 |
| `bind` | `string` | `""`（自动识别） | API 绑定网卡 IP；留空时自动查找本机 Tailscale 网卡（`100.64.0.0/10`），仅本地调试时可填 `"127.0.0.1"` |
| `writeEnabled` | `boolean` | `true` | 启动时是否允许 `/write` 写入文件（可在控制台实时开关） |
| `execEnabled` | `boolean` | `true` | 启动时是否允许 `/exec` 执行 Shell 命令（可在控制台实时开关；若需严格锁死在目录内建议关闭） |
| `logRetentionDays` | `number` | `14` | `logs/` 目录日志保留天数，启动时自动清理超过该天数的历史 `.log` / `.jsonl` 文件 |
| `defaultExecTimeoutMs` | `number` | `300000`（5 分钟） | `/exec` 未传超时参数时的默认命令超时时间（毫秒） |
| `maxExecTimeoutMs` | `number` | `900000`（15 分钟） | `/exec` 允许设置的最大命令超时上限（毫秒） |

> 提示：`data/workspaces.json`（保存的项目目录列表）与 `data/extra-reads.json`（临时外部只读白名单）由控制台自动维护，无需手动编辑。

## 目录结构

```text
muse-ai-mcp-local-server/
├── package.json
├── start.ps1                 # Windows PowerShell 启动脚本
├── config.example.json       # 可选本地配置示例（复制为 config.local.json 生效）
├── data/                     # 自动保存的项目目录列表（workspaces.json）
├── logs/                     # 按天切分的文本与 JSONL 日志
└── src/
    ├── index.mjs             # 入口与优雅退出
    ├── config.mjs            # 参数/环境变量/配置文件加载与 Tailscale 网卡识别
    ├── state.mjs             # Token、权限开关、多项目目录热切换与统计状态
    ├── logger.mjs            # 彩色终端 + 按天文件落盘 + SSE 日志广播
    ├── security.mjs          # 路径越界/符号链接/敏感文件防护与安全 Token 校验
    ├── executor.mjs          # Shell 命令流式执行与进程树中止管理
    ├── api-server.mjs        # Tailscale 侧 HTTP API 服务
    ├── dashboard-server.mjs  # 127.0.0.1 侧实时控制台与控制 API
    └── public/
        └── index.html        # 实时可视化控制台界面
```
