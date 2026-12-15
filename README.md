# Paseo MCP Gateway

[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Paseo](https://img.shields.io/badge/Paseo-0.21.1-6366f1.svg)](https://paseo.sh/docs/plugins/reference)
[![Protocol](https://img.shields.io/badge/MCP-OAuth%202.0-0ea5e9.svg)](https://developers.google.com/connected-apps/mcp/oauth)

通过 HTTPS 与 OAuth MCP 将授权项目、Git 工作树、批量编辑、Docker 隔离验证与 Paseo 任务安全接入 Gemini 网页版，并内置 GOST Relay 与 Cloudflared 隧道托管、配置备份和调用审计。

> [!NOTE]
> 本插件仅提供 OAuth MCP 入口，默认监听本机 `127.0.0.1:6769` 并由同机 HTTPS 反代或托管隧道转发；初始项目列表为空、新项目权限默认全部关闭、默认开启网页优先模式；所有管理操作均通过 Paseo RPC 完成，不暴露 HTTP 管理接口。

## 一键安装

在已启用插件的 Paseo 主机上运行以下命令。要求 Paseo 0.21.1 及以上、Git、Node.js 及 npm，建议使用 Node.js 22。安装会下载锁定的运行依赖并准备插件入口。

```bash
paseo plugin add git:maomomo-eth/paseo-mcp-gateway --ref v1.0.0
paseo plugin ls paseo-mcp-gateway
```

状态为 `running` 后，从侧栏打开 **MCP Gateway**，按[人工操作指引](#人工操作指引照着点即可)配置公网入口、授权项目并配对。安装不会自动开放项目权限。Cloudflared、GOST 和 Docker 按需单独配置。

**升级或回退**：先备份配置，在 Git 托管安装中用以下命令切换到指定版本。将标签换成目标发行版，切换前确认数据格式兼容。已有路径安装请勿同时启用第二份网关。

```bash
paseo plugin update paseo-mcp-gateway --ref v1.0.0
```

**离线安装**：从 [GitHub Releases](https://github.com/maomomo-eth/paseo-mcp-gateway/releases) 下载带版本号的插件 ZIP 和对应的 `.sha256` 文件，不要使用 GitHub 自动生成的源码包。以 Linux 为例，在空目录中校验并解压：

```bash
sha256sum -c paseo-mcp-gateway-v1.0.0.zip.sha256
unzip paseo-mcp-gateway-v1.0.0.zip
paseo plugin add "$PWD/paseo-mcp-gateway"
```

离线安装不需要运行 npm，须保留解压目录。更新时先校验新包，替换原目录内的插件文件，再执行 `paseo plugin reload paseo-mcp-gateway`。

## 快速导航

- [架构与核心特性](#架构与核心特性)
- [发给 Paseo Agent 自动部署](#发给-paseo-agent-自动部署)
- [人工操作指引（照着点即可）](#人工操作指引照着点即可)
- [日常使用：网页优先工作流](#日常使用网页优先工作流)
- [进阶配置：Docker 隔离验证](#进阶配置docker-隔离验证)
- [工具、权限与全局规则速查](#工具权限与全局规则速查)
- [运维管理、备份与常见问题](#运维管理备份与常见问题)
- [本地开发与独立调试](#本地开发与独立调试)
- [安全边界与参考资料](#安全边界与参考资料)
- [开源协议](#开源协议)

## 架构与核心特性

```mermaid
flowchart LR
    Gemini["Gemini 网页版 (Custom apps)"] -->|"HTTPS + OAuth 2.0 (PKCE)"| Ingress["公网 HTTPS 入口 (Cloudflared / Caddy / GOST)"]
    Ingress -->|"转发全部路径到 127.0.0.1:6769"| Gateway["Paseo MCP Gateway (OAuth · 沙箱 · 审计)"]
    PaseoUI["Paseo 管理面板 (设置 → 插件 → MCP Gateway)"] -->|"仅走 Paseo RPC（无 HTTP 管理端口）"| Gateway
    Gateway --> FS["文件与批量编辑 (读取 / 补丁 / 回收站)"]
    Gateway --> Git["Git 与多工作树任务 (Worktree / 任务板 / 租约)"]
    Gateway --> Docker["Docker 隔离验证 (断网只读容器跑 npm 脚本)"]
    Gateway --> Agent["Paseo Agent 编排 (人工核对后手动委派)"]
```

| 模块 | 核心能力 |
| --- | --- |
| 安全接入 | 仅接受 OAuth 2.0 令牌（动态客户端注册 + PKCE + 5 分钟一次性配对码），刷新令牌轮换，重启自动恢复已配对会话 |
| 零公网 IP 穿透 | 内置 **Cloudflared 隧道**（支持面板一键下载官方固定版本并校验 SHA-256）与 **GOST Relay**，也支持同机 Caddy / Nginx 反代 |
| 精细项目沙箱 | 默认零授权；按项目独立控制 9 项权限，自动阻断项目重叠、符号链接、硬链接及 `.env` / 私钥 / `.git` 元数据目录 |
| 网页优先开发 | 支持多聊天并发使用独立 Git worktree、任务板跨会话接续、`context_pack` 增量读取、批量编辑与统一补丁预检回滚 |
| Docker 隔离验证 | 在禁网、只读、非特权本地容器中运行 `test` / `typecheck` / `lint` / `build`，支持 `apply_and_verify` 失败自动回滚 |
| 可控 Agent 编排 | 默认开启网页优先模式禁止网页直接派单；确需自主执行时在面板 **任务中心** 人工核对目标与模型后手动委派 |

## 发给 Paseo Agent 自动部署

你可以直接把下面这段指令和本仓库地址发给运行在目标主机上的 **Paseo Agent**，它会全自动完成环境检查、拉取源码、构建测试、安装插件与外网验收，只在必须由你本人点选凭据和授权时暂停并给出明确指引。

### 直接发给 Paseo Agent 的指令

```text
请阅读 https://github.com/maomomo-eth/paseo-mcp-gateway 的 README.md，严格按照其中的“Agent 自动部署流程”在这台机器上部署 Paseo MCP Gateway 插件。
1. 请先向我确认公网入口方案（默认推荐 Cloudflared 隧道）和专用 HTTPS 域名。
2. 环境检查、源码构建、测试、插件安装与运行状态检查请由你自动执行。
3. 需要我本人操作的外部平台配置、在 Paseo 面板粘贴凭据/授权项目、以及在 Gemini 网页版配对，请按 README 中的“人工操作指引”一步步发给我，绝不要让我把 Token、密码或配对码发在聊天里。
4. 我在面板点击保存后，请帮我自动验收外网 HTTPS 入口连通性。
```

### Agent 自动部署流程

> [!IMPORTANT]
> 给 Paseo Agent 的安全红线：
>
> 1. **严禁索要敏感凭据**：不要让用户在聊天中发送 Tunnel Token、Relay 密码、SOCKS5 密码或一次性配对码。
> 2. **严禁绕过面板私改授权**：不要直接编辑 `~/.paseo-mcp-gateway/config.json` 填入凭据或私自为项目开启写、删、推送、Agent 编排权限。
> 3. **严禁跳过验活**：在通知用户去 Gemini 配对前，必须用 `curl` 实测外网 3 个端点全部符合预期状态码。

#### 阶段 0：向用户确认 2 项信息

若用户尚未告知，先询问以下两项再开始：

1. **公网入口方案**（三选一）：默认推荐 **方案 A：Cloudflared 隧道**（无需公网 IP）；也可选择 **方案 B：同机反向代理** 或 **方案 C：GOST Relay**。
2. **专用 HTTPS 域名**（例如 `https://mcp.example.com`）以及希望存放源码的目录。

#### 阶段 1：环境自检（Agent 自动执行）

运行以下命令确认基础环境（要求 Node.js 20 及以上，建议 22.x；Git 支持 `git switch`；Paseo 目标版本 0.21.1 及以上）：

```bash
node -v && npm -v && git --version && paseo --version && paseo plugin ls
```

按所选方案补充检查：

- 选择 **方案 C（GOST Relay）** 时，检查 Go 版本（Linux 需 1.25 及以上）：`go version`
- 需要 **Docker 隔离验证** 时，检查本机 Docker：`docker info --format '{{.ServerVersion}}'`

若任一前置依赖缺失或 `paseo plugin ls` 无法连接 Daemon，停止安装并告知用户需要补齐的组件。

#### 阶段 2：拉取源码、构建并测试（Agent 自动执行）

```bash
git clone https://github.com/maomomo-eth/paseo-mcp-gateway.git
cd paseo-mcp-gateway
npm install
npm run typecheck
npm run build
npm test
```

按所选隧道方案准备辅助程序（可选，可提前装好免去人工等待）：

- **方案 A**（Cloudflared 隧道）：预装固定官方版本 `2026.12.0`（自动校验 SHA-256，安装到 `${PASEO_GATEWAY_DIR:-$HOME/.paseo-mcp-gateway}/cloudflared`）：

  ```bash
  npm run install:cloudflared
  # 若下载 GitHub Release 需要走本地 SOCKS5 代理，改用：
  # npm run install:cloudflared -- --proxy socks5://127.0.0.1:1080
  ```

- **方案 C**（GOST Relay）：编译并按 `0700` 权限安装 Go 中继程序：

  ```bash
  npm run build:relay
  data="${PASEO_GATEWAY_DIR:-$HOME/.paseo-mcp-gateway}"
  install -d -m 700 "$data"
  install -m 700 dist/gateway-relay "$data/gateway-relay"
  ```

#### 阶段 3：安装插件到 Paseo 并核验状态（Agent 自动执行）

构建产物位于 `dist/plugin`，会保留父目录依赖，直接按路径安装即可：

```bash
paseo plugin install "$PWD/dist/plugin"
paseo plugin ls
```

确认输出中 `paseo-mcp-gateway` 的状态为 `running`。若状态异常，执行 `paseo plugin logs paseo-mcp-gateway` 排查（常见原因：端口 `6769` 被占用、未启用受信任插件等）。

#### 阶段 4：暂停并引导用户完成人工步骤

插件处于 `running` 后，**Agent 停止自动修改**，按用户所选方案，将下方 [人工操作指引（照着点即可）](#人工操作指引照着点即可) 中的 **第一步（配置公网入口）** 与 **第二步（在 Paseo 面板授权项目）** 发给用户，请用户在 Paseo 面板点击 **保存** 后回复“已保存”。

#### 阶段 5：外网连通性验收（用户保存后，Agent 自动执行）

将下方 `mcp.example.com` 替换为用户域名并执行验收：

```bash
curl -i https://mcp.example.com/.well-known/oauth-authorization-server
curl -i https://mcp.example.com/mcp
curl -i https://mcp.example.com/admin/config
```

验收通过标准（3 项必须全部符合）：

| 请求路径 | 期望 HTTP 状态码 | 额外核对项 |
| --- | --- | --- |
| `/.well-known/oauth-authorization-server` | `200` | 返回 JSON 元数据且 `issuer` 与公网域名一致 |
| `/mcp` | `401` | 响应头 `WWW-Authenticate` 中包含 `resource_metadata` |
| `/admin/config` | `404` | 确认未暴露管理接口，反向代理目标无误 |

3 项全部通过后，将下方 **第三步（在 Gemini 网页版完成配对）** 发给用户，即完成全部部署。

## 人工操作指引（照着点即可）

以下 3 步涉及外部账号登录、凭据填写与目录授权，必须由你本人操作，全程约 3 至 5 分钟。

### 第一步：配置公网 HTTPS 入口（三选一）

请先从下表选择一种最适合你网络环境的方案，再按对应步骤操作。不要与其他网站或应用共用同一域名。

| 方案 | 适合场景 | 需要公网 IP / 自有 VPS | 前置代理支持 | 推荐程度 |
| --- | --- | --- | --- | --- |
| **方案 A：Cloudflared 隧道** | 家用电脑、内网主机、不想折腾反代和证书 | 否（只需托管在 Cloudflare 的域名） | 实验性 SOCKS5（仅 HTTP/2） | 强烈推荐 |
| **方案 B：同机 HTTPS 反代** | 插件本身就运行在带公网 IP 的云服务器上 | 是（本机自带公网 IP） | 不需要 | 推荐 |
| **方案 C：GOST Relay** | 内网主机且需要经由自有 VPS + 原生 SOCKS5 穿透 | 是（需要一台带 GOST v3 服务的中转 VPS） | 原生支持 SOCKS5 | 进阶备选 |

#### 方案 A：使用 Cloudflared 隧道（推荐）

数据流：`Cloudflare Edge → 远程托管 cloudflared 隧道 → 本机 127.0.0.1:6769`。

##### 1. 在 Cloudflare 后台创建隧道

1. 登录受信任的专用个人 Cloudflare 账号，进入 **Zero Trust Dashboard**。
2. 依次点击 **Networks → Tunnels → Create a tunnel**，隧道类型选 **Cloudflared**（即 Remotely-managed Tunnel），任意起一个名称后保存。
3. 在安装命令页面中，只复制 `cloudflared service install` 后面的那一长串纯 **Tunnel Token** 字符串（不要把整条命令都复制进去）。
4. 切换到 **Public Hostname** 标签，点击 **Add a public hostname**：
   - **Domain / Subdomain**：填你的专用域名（例如 `mcp.example.com`）。
   - **Service Type**：选 `HTTP`。
   - **URL**：填 `127.0.0.1:6769`（如果改过网关端口，填对应端口）。
5. 确认该域名在 Cloudflare 的 **SSL/TLS → Edge Certificates** 中已开启 **Always Use HTTPS**（Cloudflare 边缘会自动注入 `X-Forwarded-Proto: https` 并透传 `Host`）。
6. **切勿**在 OAuth 和 `/mcp` 路径前开启 Cloudflare Access 交互式登录页，否则 Gemini 无法完成 OAuth 握手。

##### 2. 在 Paseo 面板启用 Cloudflared

1. 打开 Paseo，进入 **设置 → 插件 → MCP Gateway**。
2. 点击展开 **Gemini 与网关**，在 **公网 HTTPS 域名** 中填入 `https://mcp.example.com`（只填协议和域名，不要带末尾 `/` 或 `/mcp`）。
3. 点击展开 **Cloudflared 隧道**：
   - 如果提示未安装，直接点击 **一键安装 cloudflared (2026.12.0)** （若此前已保存 SOCKS5 前置代理，下载会自动复用该代理）。
   - 打开 **启用 Cloudflared 隧道** 开关。
   - 把刚才复制的纯 Token 粘贴到 **Tunnel Token** 输入框。
4. 点击页面顶部的 **保存** 按钮。
5. 等待几秒，看到 **Cloudflared 隧道** 标题旁显示 **隧道已连接** 即成功。收起该分组不会停止隧道，标题仍会实时显示连接状态。

> [!TIP]
> 关于 `cloudflared` 程序路径与实验性 SOCKS5 前置代理：
>
> - **程序查找顺序与权限**：插件优先检查 `${PASEO_GATEWAY_DIR:-$HOME/.paseo-mcp-gateway}/cloudflared`（要求数据目录与可执行文件权限均为 `0700` 且非符号链接），否则回退系统标准路径（macOS 为 `/opt/homebrew/bin/cloudflared`、`/usr/local/bin/cloudflared`、`/usr/bin/cloudflared`；Linux 为 `/usr/local/bin/cloudflared`、`/usr/bin/cloudflared`）。权限不安全时会拒绝启动。也可在项目根目录运行 `npm run install:cloudflared`（支持 `--use-config-proxy` 或 `--proxy socks5://127.0.0.1:1080`）。
> - **凭据隔离**：插件仅通过最小环境变量 `TUNNEL_TOKEN` 传递凭证，不放入命令行参数，也不继承无关环境变量。Token 与 SOCKS5 密码以 `0600` 权限保存在数据目录 `config.json` 中，管理接口和“配置备份”均不会返回凭据。
> - **SOCKS5 前置代理**（实验性，仅 HTTP/2）：官方 `cloudflared` 原生不支持出站 SOCKS5（且会忽略 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`，Go 二进制也无法被 `LD_PRELOAD` 类 `proxychains` 拦截）。开启面板中的 **SOCKS5 前置代理（实验性，仅 HTTP/2）** 后，插件会在 `127.0.0.1` 启动本地 TCP 到 SOCKS5 转发器，配合 `--protocol http2` 与 `--edge` 参数穿透到边缘节点（域名交由代理端解析，端到端 TLS 证书仍由 `cloudflared` 校验）。该模式不支持 QUIC，且依赖内部测试参数，未来版本不保证永久兼容；如需原生代理或 QUIC 穿透，建议使用 **方案 C（GOST Relay）** 或宿主机网络层 TUN 透明代理。

#### 方案 B：使用同机 HTTPS 反向代理（以 Caddy 为例）

##### 1. 配置域名与同机反向代理

将专用域名解析到本机公网 IP，让反向代理把该域名的**全部路径**转发到 `127.0.0.1:6769`（OAuth 服务发现、动态注册、授权与令牌交换均需独立路径，不可只转发 `/mcp`）。

同机 Caddy 配置示例（替换 `mcp.example.com` 后使用）：

```caddyfile
mcp.example.com {
    reverse_proxy 127.0.0.1:6769 {
        header_up Host {host}
        header_up X-Forwarded-Proto https
        flush_interval -1
    }
}
```

反代层额外安全要求：

- 保留公网 `Host`，显式覆盖 `X-Forwarded-Proto` 为 `https`。
- 限制请求频率与请求体大小，禁用缓存和响应缓冲。
- 日志中不要记录 `Authorization` 头、请求体或查询字符串。
- 不要在入口前套一层交互式登录页或 Basic Auth。

##### 2. 在 Paseo 面板绑定域名

打开 Paseo → **设置 → 插件 → MCP Gateway** → 展开 **Gemini 与网关** → 在 **公网 HTTPS 域名** 填入 `https://mcp.example.com`（不加路径）→ 点击顶部 **保存**。

#### 方案 C：使用 GOST Relay

数据流：`远端 HTTPS 反代 → 远端回环 127.0.0.1:16769 → GOST v3 Relay → 本机 127.0.0.1:6769`。

##### 1. 准备远端中继与本机辅助程序

1. 远端服务器需已运行允许 TCP BIND 的 GOST v3 服务（示例连接端口为 `8420`，非网站端口），且远端 HTTPS 反代的上游指向远端回环地址 `127.0.0.1:16769`（勿与其他实例共用同一远端端口）。可参考 [deploy/gost-relay.example.json](./deploy/gost-relay.example.json)。
2. 若尚未编译本机辅助程序，在项目根目录执行（需 Linux 与 Go 1.25 及以上）：

   ```bash
   npm run build:relay
   data="${PASEO_GATEWAY_DIR:-$HOME/.paseo-mcp-gateway}"
   install -d -m 700 "$data"
   install -m 700 dist/gateway-relay "$data/gateway-relay"
   ```

##### 2. 在 Paseo 面板启用 GOST Relay

1. 打开 Paseo → **设置 → 插件 → MCP Gateway**，先在 **Gemini 与网关** 填入 **公网 HTTPS 域名**。
2. 展开 **GOST Relay**，打开 **启用 GOST Relay** 开关，按提示填写：
   - **远端回环端口**：默认 `16769`。
   - **Relay 主机**、**Relay 端口**（地址与端口分开填）、**Relay 用户名** 与 **Relay 密码**。
   - **传输协议**：跨公网务必选 **TLS**（可按需填 **TLS 证书域名**，默认按主机校验）；明文 **TCP** 仅限已有加密保护的内网链路。
   - **smux 版本**：必须与远端 GOST 服务端一致（`v1` 或 `v2`）。
   - 需要前置代理时打开 **SOCKS5 前置代理** 并填主机、端口及可选账号密码。
3. 点击顶部 **保存**。连接失败会自动退避重试（最长间隔 30 秒），看到标题旁显示 **远端映射已建立** 即成功。

补充说明：

- 密码保存在数据目录 `config.json` 中（文件权限 `0600`，目录权限 `0700`），管理接口和配置备份均不返回密码。留空保留原密码；清空用户名并保存则移除认证；变更认证目标时须重新输入对应密码。
- 升级自旧版本时首次启动会自动导入旧 GOST 连接参数，之后独立使用插件数据目录的 `config.json`。关闭 Relay、停用网关或停止插件时隧道同步退出。

### 第二步：在 Paseo 面板给项目授权

1. 打开 Paseo，进入 **设置 → 插件 → MCP Gateway**。
2. 在置顶展开的 **授权项目** 分组右上角，点击 **添加项目**。
3. 在弹出的 **选择 Paseo 项目** 窗口中，搜索并选中要开放的仓库（会自动填入项目名称和真实根目录，不使用工作区或 worktree 路径）；也可以点 **手动填写** 输入名称和真实绝对路径。
4. 刚添加的项目只是草稿，**全部权限默认关闭**。点击展开该项目，按需打开权限开关（首次接入建议先只打开 **读取与搜索** 和 **查看 Git**，确认跑通后再按需放开写权限）。
5. 点击页面右上角的 **保存** 按钮，授权才会生效。

> [!IMPORTANT]
>
> - 候选项目列表仅在 Paseo 管理面板中读取，不会通过 MCP 对外泄露；服务端保存时会复核真实路径并拒绝重复或相互包含的目录。
> - **每次插件启动后，首次调度 Agent 前须先打开一次该管理面板**，让服务端取得当前主机的 Paseo SDK 上下文。

### 第三步：在 Gemini 网页版完成配对

> [!NOTE]
> 请先确认你的 Google 账号已具备 `Connected Apps → Custom apps` 入口。按 Google 当前 [Gemini 自定义应用说明](https://support.google.com/gemini/answer/17209137?hl=en)，需年满 18 岁、位于美国、使用个人 Google 账号、开启历史记录，且界面使用英语。

1. 在 Paseo 面板展开 **Gemini 与网关**，确认顶部显示 **运行中**，然后点击 **复制 MCP 地址**（内容形如 `https://mcp.example.com/mcp`）。
2. 在浏览器打开 [Gemini 网页版](https://gemini.google.com/)，依次进入 **Settings → Connected Apps → Custom apps**（部分界面需先进入 **Personal Intelligence**），点击添加应用，粘贴刚才复制的 MCP 地址。
3. 点击 **Next**（网关支持 Google 的动态客户端注册与 PKCE 流程，无需填写 Client Secret）。
4. 浏览器会跳转到你的域名授权页，**先核对浏览器地址栏确为你本人的域名**，然后切回 Paseo 面板点击 **复制一次性配对码**（5 分钟内有效，切勿发到聊天窗口），粘贴到授权页并确认授权。
5. 回到 Gemini 对话框，输入 `@` 选中刚才添加的应用，发送一句“列出授权项目”。如果返回了你刚刚授权的项目列表，说明已经全部连通。

#### 授权有效期与撤销

- **单连接与持久化**：目前仅支持一个活跃的 Gemini 连接，且仅允许 Google 正式回调地址。重启插件会自动恢复已完成的配对（不恢复未完成授权或一次性配对码）。
- **令牌有效期**：访问令牌最长 1 小时，刷新令牌每次轮换，最长授权期为 30 天（重启不会延期）。
- **随时撤销**：在 **Gemini 与网关** 点击 **撤销 Gemini 授权**，或关闭 **启用 OAuth MCP 服务** 并保存、更换公网域名/本机监听端口、重新配对，都会使旧授权立即失效。关闭服务也会同步停止网关托管的 GOST 和 Cloudflared 隧道。
- **私有凭据文件**：本机 `config.json` 中保存访问令牌和刷新令牌的 SHA-256 摘要及客户端注册信息（含客户端密钥），请勿将其当作可分享的备份文件。

## 日常使用：网页优先工作流

网关默认开启 **网页优先（关闭 MCP 直接调度 Agent）** 模式（`webFirst`，包括未配置此字段的旧版本）。该模式下 Gemini 网页版可以直接读写、开 worktree、批量改代码和跑隔离验证，但**不能**自动创建 Agent 或向 Agent 追加指令；确需持续自主执行时，由你在 Paseo 面板的 **任务中心** 核对任务目标、摘要与模型后再手动委派。授权不足或检查失败不会自动派单。

推荐在 Gemini 中的协作流程：

1. **选择项目与工作树隔离**：调用 `list_allowed_projects` 选择目标项目。多个聊天同时修改同一仓库时，调用 `git_worktree_create` 为每个写任务创建独立工作树，无需启动 Agent。
2. **创建持久任务**：调用 `task_create` 指定项目、目标和可选工作树，后续调用传入 `projectId` 和 `taskId` 由网关定位目录（文件工具使用的 `workspaceId` 来自 `git_worktree_list`，不是 Paseo 宿主工作区编号）。
3. **高效读取上下文**：调用 `context_pack` 一次汇总多项目/工作树的目录、增量文件与 Git 状态（已缓存文件可传 `knownHash`，长文件用 `nextOffset` 续读）；调用 `fs_read_batch` 按行范围批量读取多个文件。
4. **安全批量修改**：调用 `fs_batch_edit` 集中提交多处修改（修改已有文件建议传 `expectedHash` 防覆盖）；统一差异补丁可先调用 `patch_preview` 预览，再调用 `apply_patch` 应用。批量工具会先预检，写入异常时尝试恢复（不保证进程意外崩溃时回滚；一次工具调用也不保证客户端仅弹一次确认）。
5. **跨聊天接续与收尾**：用 `task_update` 维护简短摘要（目标和摘要会持久保存在本机，请勿填入凭据），换新聊天时用 `task_board` 和 `task_resume` 接续；完成后用 `task_close` 释放写租约（不会删除工作树或自动提交）。未传 `taskId` 的写操作仅在单次调用期间互斥。

## 进阶配置：Docker 隔离验证

隔离验证允许 Gemini 在 **完全断网、只读根文件系统、非特权用户**（`65532:65532`）的本地 Docker 容器中执行项目的固定 npm 脚本，既能自动跑完 `typecheck` / `test` / `lint` / `build`，又不会在宿主机直接执行任意代码。

### 启用步骤

1. 在 Paseo 面板展开目标项目，同时打开 **读取与搜索** 和 **执行隔离验证** 两个开关。
2. 在 **隔离验证镜像（本地 Docker）** 中填入本机已存在的可信 Linux Docker 镜像名（镜像必须在本地可通过 `docker image inspect` 查到，容器使用 `--pull=never`，不会自动联网拉取，也绝不回退到宿主执行）。
3. 按项目内存需求选择 **验证容器内存上限**（可选 `512 MiB`、`1 GiB`、`2 GiB`、`4 GiB`，默认 `1 GiB`；容器会自动将 Node 堆上限设为该预算的 3/4）。
4. 点击顶部 **保存**。

### 构建最小可用检查镜像

容器启动时会把过滤后的源码只读挂载到 `/input:ro`（自动排除 `.git`、`node_modules`、根目录 `dist`、黑名单文件与链接），复制到 `/workspace`（256 MiB tmpfs）后执行 `npm run <脚本>`。因此镜像内需具备 `/bin/sh`、`cp`、Node.js、npm，并把项目依赖预装在 `/node_modules`（确保 UID/GID `65532` 可读）：

```dockerfile
FROM node:22-alpine
WORKDIR /
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && chmod -R a+rX /node_modules
```

在项目目录构建本地镜像后，将镜像名（例如 `my-project-check:local`）填入项目配置即可：

```bash
docker build -t my-project-check:local -f Dockerfile.check .
```

### 常用验证工具

- `project_run_check`：运行 `package.json` 中定义的固定脚本（仅限 `test`、`typecheck`、`lint`、`build`），耗时任务可设 `background: true` 后台执行。
- `apply_and_verify`：一次提交编辑/补丁并执行检查，默认失败自动回滚（多步或耗时检查建议开启 `background: true`）。
- `check_status` / `check_cancel`：查询检查终态与回滚回执，或取消在途检查。每次新操作请使用独立 `operationId`；断线或刷新令牌后先用 `check_status` 查询原回执，不要直接重复写入。

## 工具、权限与全局规则速查

### 权限与工具映射

| 面板开关 | 权限键 | 对应 MCP 工具与限制 |
| --- | --- | --- |
| 无需项目权限 | 无 | 通过鉴权即可调用 `list_allowed_projects`（含绝对路径）与 `paseo_list_providers` |
| 读取与搜索 | `fsRead` | `fs_list_dir`、`fs_read_file`、`fs_search`（支持行范围、通配符与 RE2 正则）、`fs_read_batch`、`context_pack`、`patch_preview` |
| 新建与修改 | `fsWrite` | `fs_write_file`、`fs_edit_file`（仅替换唯一匹配）、`fs_batch_edit`、`apply_patch`（校验哈希或编辑已有文件另需 `fsRead`） |
| 删除与移动 | `fsDelete` | `fs_delete_file`（先备份至 `.trash/<时间戳>/<项目 ID>/`）、`fs_move_file`（另需 `fsWrite`）；批量删除项同样要求此权限 |
| 查看 Git | `gitRead` | `git_status`、`git_diff`、`git_log`、`git_worktree_list`、`git_branch_list`、`git_review` |
| 分支、暂存与提交 | `gitWrite` | `git_branch`、`git_add`、`git_commit`（必须列出具体文件）、`git_worktree_create`（另需工作树访问权限） |
| 访问已核验的 Git 工作树 | `allowWorktreeAccess` | 允许定位与主仓库双向核验的工作树，具体文件/Git/验证操作仍需各自权限 |
| 执行隔离验证 | `runChecks` | `project_run_check`、`apply_and_verify`、`check_status`、`check_cancel`（另需 `fsRead`，修改并验证按改动叠加写/删权限） |
| 推送到远端 | `gitPush` | `git_push`（仅推送到已有远端的同名分支，不提供强推或重置工具） |
| 任务管理 | 任意读写/Git/验证权限 | `task_create`、`task_resume`、`task_update`、`task_board`、`task_close` |
| 调度 Paseo Agent | `allowAgentOrchestration` | `paseo_list_workspaces`、`paseo_list_agents`、`paseo_spawn_agent`、`paseo_send_prompt`、`paseo_get_agent_status`、`paseo_wait_agent` |

### 全局配置与 Agent 编排规则

在面板的 **全局配置** 分组中可配置所有项目的默认规则（`globalRules`），文本框支持每行一项或用中英文逗号分隔。单个项目的 Provider、允许模式和默认模式会继承全局配置，填写后仅覆盖对应列表，清空即恢复继承：

- **Provider 或 Provider/模型**（`allowedProviders`）：填 Provider 名或 `provider/model`，两级都留空时允许全部；限制具体模型时创建请求必须显式传入模型。
- **允许的 Agent 模式**（`allowedModes`）：填 `modeId` 或 `provider/modeId`（例如 `codex/auto-review`）。显式指定模式与默认模式都必须落在有效白名单内，否则拒绝创建。
- **默认 Agent 模式**（`defaultModes`）：仅在请求省略 `modeId` 时生效，优先匹配 `provider/modeId`，其次通用模式，均未匹配则沿用宿主策略。每个 Provider 和通用模式各限一项。注意自动审查不能保证所有操作都无需人工确认。
- **拒绝规则**（`denyGlobs`）：始终叠加内置、全局和项目三条规则，命中任意一条即拒绝访问。

Agent 编排归属与限流机制：

- 开启编排后，可按 `projectId` 筛选 `paseo_list_workspaces` 与 `paseo_list_agents`（省略时仅显示允许编排的项目），并可查看已有 Agent 的状态、最新输出和等待轮次结束。
- `managedByGateway` 标识该 Agent 是否由网关创建并保有归属记录；只有记录有效且通过当前项目权限复核的 Agent 才允许通过 `paseo_send_prompt` 追加指令。
- 归属记录保存在数据目录的 `agents.json` 中（最多保留 2000 条，不存提示词与输出；满额优先淘汰最早的非活跃记录；丢失、移除或损坏的记录不会恢复写权限）。并发默认上限为 3，等待默认超时为 30 秒。

## 运维管理、备份与常见问题

### 日常运维与配置备份

- **修改源码后热更新插件**：

  ```bash
  npm run build
  paseo plugin reload paseo-mcp-gateway
  paseo plugin logs paseo-mcp-gateway
  ```

- **数据目录与多实例隔离**：插件默认数据目录为 `~/.paseo-mcp-gateway`，可通过 Paseo Daemon 环境变量 `PASEO_GATEWAY_DIR` 指定独立目录。不同实例不得共用同一数据目录或监听端口。
- **审计日志**：内存和 `audit.json` 各保留最近 100 次调用记录；参数摘要仅记录字段名，不记录文件正文、提示词或密钥。面板每 3 秒自动刷新。回收站 `.trash/` 不自动清理，恢复前请先核对备份路径与当前内容。
- **配置备份与迁移**：在 **配置备份** 分组中，网页端可点击 **导出 JSON** 下载文件，各端均可点击 **复制 JSON**。备份仅包含已保存的项目、权限、网关与隧道参数，不含草稿、密码、Token、OAuth 配对信息或审计日志（但含项目路径、主机名与用户名，请妥善保管）。迁移至新主机时需重新核对路径、补填密码并重新配对。

### 常见问题速查

| 现象或报错 | 常见原因 | 解决方法 |
| --- | --- | --- |
| 外网访问 `/mcp` 返回 `503` | 隧道已连通，但未填写 **公网 HTTPS 域名** 或未启用 OAuth 服务 | 在 **Gemini 与网关** 填入 `https://...` 域名并开启服务后点击 **保存** |
| 外网访问 `/admin/config` 未返回 `404` | 反向代理目标地址写错，或误转发到其他服务 | 检查 Caddy / Cloudflare / GOST 上游是否准确指向 `127.0.0.1:6769` |
| 保存端口提示“该端口已停用” | 配置了已停用的历史端口 `6768` | 改回默认 `6769` 或其他未被占用的 `1024-65535` 端口 |
| Cloudflared 状态显示 `missing` 或启动失败 | 未安装二进制，或数据目录/文件权限不是 `0700` 或为符号链接 | 在面板点 **一键安装 cloudflared**，或修复 `~/.paseo-mcp-gateway` 与文件权限为 `0700` |
| 调度 Agent 提示“请先在 Paseo 中打开网关设置” | 插件重启后尚未在 Paseo 打开过管理面板 | 打开一次 **设置 → 插件 → MCP Gateway** 让服务端获取宿主 SDK 上下文 |
| 升级或改配置后 Gemini 提示重新授权 | 更换了公网域名/本机端口、关闭过服务或点击了撤销 | 正常安全机制；在 Gemini 中重新执行配对即可 |

## 本地开发与独立调试

环境要求：Node.js 20 及以上（建议 Node.js 22 最新补丁版）、npm、支持 `git switch` 的 Git。以下命令均在项目根目录执行：

```bash
npm install
npm run typecheck
npm run build
npm test
```

- **测试说明**：`npm test` 使用临时仓库、随机回环端口、模拟反代和 Mock 模型，验证完整 OAuth 授权、工具调用、刷新和撤销流程，不推送代码也不调用付费模型。
- **测试 GOST Relay**：构建 `dist/gateway-relay` 后，可运行 `npm run test:relay` 检查协议与重连，再运行 `npm test` 额外覆盖跨进程启停测试。
- **独立 Mock 调试**：运行 `npm start` 可脱离 Paseo 单独测试 OAuth 服务发现与未授权访问。首次启动生成 `.gateway/config.json`，需填入测试用 `server.publicOrigin` 且确保 `server.proxyPort` 不与运行中的插件冲突。

## 安全边界与参考资料

- **系统账户与文件系统**：建议使用专门的系统账户与受信任的独立仓库。网关拒绝项目重叠、符号链接、硬链接及特殊文件；内置拒绝规则包含 `**/.env*`、`**/*.pem`、`**/*.key`、`**/.git/config` 和 `**/node_modules/**`，并禁止直接访问整个 `.git` 目录；自定义规则只能追加。不要授权其他不可信用户可写的目录，路径检查无法消除本地并发替换目录的竞态。
- **文件与搜索上限**：文件工具按 UTF-8 处理，单文件读写上限 2 MiB，单次读取最多返回 64000 个字符；搜索最多扫描 5000 个条目与 16 MiB 内容。
- **Git 边界**：Git 权限独立于文件权限；项目根目录须拥有独立 `.git` 目录，关联工作树须双向核验。切换分支会改动工作区，推送可能包含提交历史中的敏感内容，拒绝规则无法清洗提交历史或隔离本地 Git 配置与过滤器。
- **Agent 编排边界**：Agent 调度是独立的高权限委托，不是受文件工具约束的沙箱，实际读写、命令与联网能力取决于 Provider 与宿主策略。仅向可信客户端开放，优先在隔离环境使用；撤销网关授权不会中止已提交给宿主的任务。
- **参考文档**：[Paseo 插件接口](https://paseo.sh/docs/plugins/reference)、[Gemini 自定义应用说明](https://support.google.com/gemini/answer/17209137?hl=en)、[Google MCP OAuth 接入流程](https://developers.google.com/connected-apps/mcp/oauth)。

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源。
