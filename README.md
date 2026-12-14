# Paseo MCP Gateway

通过 HTTPS 与 OAuth MCP 将授权项目、Git 工作树、批量编辑、Docker 隔离验证与 Paseo 任务安全接入 Gemini 网页版，并内置 GOST Relay 与 Cloudflared 隧道托管、配置备份和调用审计。仅提供 OAuth MCP 入口，默认由同机 HTTPS 反代或托管隧道转发至 `127.0.0.1:6769/mcp`。初始项目列表为空，新项目权限默认关闭，且默认开启网页优先模式。

## 本地构建与测试

需要 Node.js 20 或以上版本，建议使用 Node.js 22 的最新补丁版本、npm 和支持 `git switch` 的 Git。以下命令在项目根目录执行。

```bash
npm install
npm run typecheck
npm run build
npm test
```

测试使用临时仓库、随机回环端口、模拟反向代理和 Mock 模型。官方 MCP 客户端通过 OAuth 完成授权后执行工具调用，不推送代码，也不调用付费模型。

单独运行 `npm start` 可测试 OAuth 服务发现和未授权访问。首次启动生成 `.gateway/config.json`，若未设置 `server.publicOrigin` 则提示配置后退出。使用测试用 HTTPS 域名，确保 `server.proxyPort` 不与运行中的插件冲突。完整的配对、工具调用、刷新和撤销流程可用 `npm test` 验证。

## 接入 Paseo

目标版本为 Paseo 0.21.1。先在受信任的 Daemon 上启用插件。构建会把 `manifest.json` 转成 Paseo 要求的 `paseo-plugin.json`，生成两个运行时入口及分离的客户端、服务端和共享源码。按路径安装，保留父目录的依赖。

```bash
paseo plugin install "$PWD/dist/plugin"
paseo plugin ls
```

状态应为 `running`。打开设置中的插件页面，进入 MCP Gateway，在“授权项目”中点击“添加项目”。按名称或路径搜索当前主机已登记的 Paseo 项目，核对根目录后选中。名称和项目根目录会自动填入，不使用工作区或 worktree 路径。也可选择“手动填写”，输入名称和真实绝对路径。

选中项目只会创建草稿，所有权限默认关闭。按需开启权限，点击“保存”后授权才生效。候选列表仅在管理面板中读取，不通过 MCP 对外提供。已添加的目录不会重复列出，保存时服务端仍会校验真实路径并拒绝重复或重叠的目录。

“授权项目”置顶并默认展开。点击分组标题可展开或收起“Gemini 与网关”“GOST Relay”“Cloudflared 隧道”“配置备份”和“最近调用”。收起 GOST 或 Cloudflared 不会停止隧道，标题仍显示连接状态。

在“配置备份”中，网页端可点击“导出 JSON”下载文件，各端均可点击“复制 JSON”。备份只包含已保存的项目、权限、网关和隧道配置，不包含未保存的草稿、密码、配对信息或审计日志。文件中有项目路径、主机名和用户名，请妥善保管。迁移到新主机时需要重新核对授权目录、填写密码并重新配对。

监听失败时修改端口后保存。每次插件启动后，首次调度前需要打开一次面板，让服务端取得当前主机的 Paseo SDK 上下文。

修改源码后执行：

```bash
npm run build
paseo plugin reload paseo-mcp-gateway
paseo plugin logs paseo-mcp-gateway
```

真实插件默认使用 `~/.paseo-mcp-gateway`。可通过 Daemon 环境变量 `PASEO_GATEWAY_DIR` 指定独立目录。不同实例不能共用数据目录或端口。

## 连接 Gemini 网页版

使用 [Gemini 自定义应用](https://support.google.com/gemini/answer/17209137?hl=en) 接入。先确认账号有 `Connected Apps → Custom apps` 入口。按 Google 当前说明，需年满 18 岁、位于美国、使用个人 Google 账号、启用历史记录，功能仅支持英语。

### 配置公网入口

1. 准备一个专用域名，例如 `mcp.example.com`，以及可信的 HTTPS 反向代理或隧道。域名不要与其他应用共享。
2. 在 Paseo 的 MCP Gateway 面板中填写公网域名 `https://mcp.example.com`，不附加路径，保存。默认域名为空，公网入口关闭。仅填写域名不会自动配置 DNS、证书或隧道。
3. 让同机反向代理将该域名的所有路径转发到 `127.0.0.1:6769`，或使用下方的 GOST 方案。保留公网 Host，覆盖 `X-Forwarded-Proto` 为 `https`。OAuth 发现、注册、授权和令牌交换需要独立路径，不可只转发 `/mcp`。
4. 在代理层限制请求频率和请求体大小，禁用缓存与响应缓冲，不记录授权头、请求体或查询字符串。不要在入口再套一层交互式登录页。

同机 Caddy 配置示例，替换域名后使用：

```caddyfile
mcp.example.com {
    reverse_proxy 127.0.0.1:6769 {
        header_up Host {host}
        header_up X-Forwarded-Proto https
        flush_interval -1
    }
}
```

在外网验证以下三个请求，应分别返回 200、401 和 404。第二项的响应头应包含 `resource_metadata`。若管理接口返回其他状态，先检查反向代理目标。

```bash
curl -i https://mcp.example.com/.well-known/oauth-authorization-server
curl -i https://mcp.example.com/mcp
curl -i https://mcp.example.com/admin/config
```

### 使用 GOST Relay

可选方案：远端 HTTPS 反代 → 远端回环端口 16769 → GOST v3 Relay → 本机 OAuth 入口 6769。示例中的 8420 是 GOST 服务端的连接端口，不是网站端口。远端需要已有允许 TCP BIND 的 GOST 服务及可用的 HTTPS 域名。请勿与其他实例共用同一远端映射端口。

插件负责启动和停止 Go 辅助进程，不需要独立的 GOST 服务。以下命令在 Linux 和 Go 1.25 以上环境中执行，数据目录须与 Paseo 插件一致：

```bash
npm run build:relay
data="${PASEO_GATEWAY_DIR:-$HOME/.paseo-mcp-gateway}"
install -d -m 700 "$data"
install -m 700 dist/gateway-relay "$data/gateway-relay"
```

在 Paseo 的 MCP Gateway 设置中打开 GOST Relay，所有参数直接在面板中维护，无需独立 GOST 服务或外部 JSON 文件。

1. 填写 Relay 主机、端口、用户名和密码，以及远端回环端口。地址和端口分开填写。
2. 传输协议选择 TLS 或 TCP。使用 TLS 时可指定证书域名，默认按 Relay 主机验证证书。跨公网应使用 TLS，明文 TCP 仅适用于已有加密保护的链路。smux 版本必须与服务端一致。
3. 需要前置代理时打开 SOCKS5，填写主机、端口以及可选的用户名和密码。
4. 保存后，连接参数有变化时插件自动重连。远端 HTTPS 代理的上游使用远端回环地址，例如 `127.0.0.1:16769`。未填写公网域名时隧道可建立，但入口只返回 503。

升级首次启动时，插件从旧版选择的 GOST 配置导入连接参数，后续独立使用插件数据目录中的 `config.json`。密码在该文件中以明文保存，文件权限为 600，目录权限为 700。管理接口不返回 Relay 和 SOCKS5 密码。密码框留空保留已保存的密码，清除用户名并保存则移除该认证。变更认证目标时需重新输入对应密码。

连接失败会自动退避重试，最长间隔为 30 秒。关闭 Relay、停用网关或停止插件时隧道同步退出。运行 `npm run test:relay` 检查协议和重连，构建辅助进程后执行 `npm test` 可额外验证跨进程启停。

### 使用 Cloudflared 隧道

可选方案：Cloudflare Edge → 远程托管 `cloudflared` 隧道 → 本机 OAuth 入口 `127.0.0.1:6769`，无需公网固定 IP 或自建中继服务。

1. 安装 `cloudflared` 可执行文件。可在 Paseo 设置面板“Cloudflared 隧道”分组直接点击**一键安装 / 更新 `cloudflared`**（固定官方版本 `2026.12.0` 并强校验 SHA-256；若已保存 SOCKS5 前置代理，下载会自动复用该代理），或在项目根目录执行命令行安装脚本：

   ```bash
   npm run install:cloudflared
   # 如需通过已保存的网关 SOCKS5 配置或指定代理下载：
   npm run install:cloudflared -- --use-config-proxy
   npm run install:cloudflared -- --proxy socks5://127.0.0.1:1080
   ```

   插件启动时优先检查数据目录 `${PASEO_GATEWAY_DIR:-$HOME/.paseo-mcp-gateway}/cloudflared`（要求数据目录权限为 `0700`，文件权限为 `0700` 且非符号链接）；若数据目录中不存在，则回退到系统标准路径（macOS 为 `/opt/homebrew/bin/cloudflared`、`/usr/local/bin/cloudflared`、`/usr/bin/cloudflared`，Linux 等系统为 `/usr/local/bin/cloudflared`、`/usr/bin/cloudflared`）。若发现路径权限不安全则拒绝启动。
2. 在 Cloudflare Zero Trust Dashboard 创建 **Remotely-managed Tunnel**，添加 Public Hostname（例如 `mcp.example.com`）指向 `http://127.0.0.1:6769`（端口须与“本机反向代理端口”一致）。保持默认 `Host` 请求头透传，在域名的 SSL/TLS 中开启 `Always Use HTTPS`（Cloudflare 边缘会自动注入 `X-Forwarded-Proto: https`），不要在 OAuth 与 `/mcp` 路径前添加 Cloudflare Access 交互式登录页。
3. 在 Paseo 的 MCP Gateway 设置中打开“Cloudflared 隧道”，粘贴纯 Tunnel Token 字符串并保存。未填写公网域名时隧道可连接，但本地入口只返回 503。
4. 远程托管隧道的入口路由规则由 Cloudflare 账号下发，请仅使用受信任的专用个人 Cloudflare 账号。插件仅通过最小环境变量 `TUNNEL_TOKEN` 传递凭证，不放入命令行参数或继承无关环境变量；Token 与 SOCKS5 密码以明文保存在插件数据目录 `config.json`（权限 `0600`）中，管理接口和“配置备份”均不会返回这些凭据。
5. **SOCKS5 前置代理（实验性，仅 HTTP/2）**：官方 `cloudflared` 原生不支持通过出站 SOCKS5 代理连接 Cloudflare 边缘，且会忽略 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`（Go 二进制亦无法被基于 `LD_PRELOAD` 的 `proxychains` 拦截）。开启该选项后，插件会在 `127.0.0.1` 启动本地 TCP→SOCKS5 转发器，并配合 `--protocol http2` 与 `cloudflared` 的测试参数 `--edge` 经由 SOCKS5 代理连向边缘节点（域名交由代理端解析，支持匿名与用户名/密码认证，TLS 端到端证书仍由 `cloudflared` 校验）。该模式不支持 QUIC，且依赖内部测试参数，未来版本不保证永久兼容；如需原生前置代理或 QUIC 穿透，建议使用上方的 **GOST Relay** 或宿主机网络层 TUN 透明代理。

### 在网页中授权

1. 在 Paseo 面板点击“复制 MCP 地址”。进入 [Gemini 网页版](https://gemini.google.com/)，选择 `Settings → Connected Apps → Custom apps`，添加 `https://mcp.example.com/mcp`。部分界面需先进入 `Personal Intelligence`。
2. 点击 `Next`。网关使用 [Google 的 OAuth 接入流程](https://developers.google.com/connected-apps/mcp/oauth)，支持动态客户端注册和 PKCE，无需填写客户端密钥。
3. 核对授权页域名，回 Paseo 点击“复制一次性配对码”，在授权页中粘贴并确认。配对码有效期为 5 分钟，不要发到聊天窗口。只对本人刚发起的连接授权。
4. 返回 Gemini，输入 `@` 选中应用，先请求列出授权项目。建议初次只授予测试目录的读取权限。连接会继承网关当前和后续新增的项目授权。
5. 在 Paseo 点击“撤销 Gemini 授权”可使现有令牌和配对码失效。关闭 OAuth MCP 服务并保存，将停止监听并断开插件管理的 GOST 和 Cloudflared 隧道。

目前仅支持一个活跃的 Gemini 连接，仅使用 Google 正式回调地址。旧版只在内存中保存授权，首次升级后需要重新配对一次。新版在重启插件后自动恢复已完成的配对，不恢复一次性配对码或未完成的授权。访问令牌有效期最长为 1 小时，刷新令牌每次轮换，最长授权期为 30 天，重启不会延期。撤销授权、关闭服务、更换公网域名或本机监听端口、重新配对都会使旧授权失效。

本机 `config.json` 中保存访问令牌和刷新令牌的 SHA-256 摘要，以及验证客户端所需的注册信息（包括客户端密钥）。不要将这个私有文件当作可分享的备份。管理面板的导出不会包含这些信息。

## 网页优先工作流

默认开启网页优先模式（`webFirst`），包括未配置此字段的旧版本。此时网页不能创建 Agent 或追加指令。确需持续自主操作时，在管理面板核对任务目标、摘要和模型后手动委派。授权不足或检查失败不会自动派单。

1. 通过 `list_allowed_projects` 选择项目。多个聊天同时修改同一仓库时，使用 `git_worktree_create` 为每个写任务开独立工作树，无需启动 Agent。
2. 用 `task_create` 指定项目、目标和可选工作树。后续调用传入 `projectId` 和 `taskId`，由网关定位目录。文件工具使用的 `workspaceId` 来自 `git_worktree_list`，不是宿主的工作区编号。
3. 用 `context_pack` 跨项目读取，已缓存完整文件可传 `knownHash`，长文件用 `nextOffset` 续读。用 `fs_read_batch` 按行选取多个文件。
4. 用 `fs_batch_edit` 集中提交多处编辑，已有文件建议传 `expectedHash`。统一差异补丁可先调用 `patch_preview`，再用 `apply_patch`。批量工具会预检，写入异常时尝试恢复，不能保证进程崩溃时回滚。一次工具调用不保证客户端只弹一次确认。
5. 用 `task_update` 保留简短摘要，换聊天后用 `task_board`、`task_resume` 接续。目标和摘要在本机持久保存，不要填入凭据。用 `task_close` 释放租约，不会删除工作树或提交代码。未传任务编号的写操作只在调用期间互斥。

### 隔离验证

单独开启项目的读取和隔离验证权限，配置本机可信的 Linux Docker 镜像。镜像需有 `/bin/sh`、`cp`、Node.js、npm 及预装的项目依赖（例如放在 `/node_modules`）。容器禁网、非特权运行，从只读源码副本复制到临时工作目录，不挂载真实项目、Git 元数据或本机依赖。没有可用镜像时不会回退到宿主执行。

`project_run_check` 运行固定的 npm 脚本（`test`、`typecheck`、`lint` 或 `build`），可设 `background` 后台执行。`apply_and_verify` 一次修改并验证，默认失败回滚。每次新操作使用独立的 `operationId`，断线或刷新授权后先用 `check_status` 查询原回执，不要直接重复写入。`check_cancel` 可取消检查。

## 工具与权限

| 权限 | 工具与限制 |
| --- | --- |
| 无项目权限 | 通过鉴权即可调用 `list_allowed_projects` 和 `paseo_list_providers`，前者包含绝对路径 |
| `fsRead` | `fs_list_dir`、`fs_read_file`、`fs_search`，支持行范围、简单通配符及 RE2 正则 |
| `fsWrite` | `fs_write_file` 新建或覆盖，`fs_edit_file` 只替换唯一匹配 |
| `fsDelete` | `fs_delete_file` 先备份至 `.trash/<时间戳>/<项目 ID>/`，`fs_move_file` 还需要写权限 |
| `gitRead` | `git_status`、`git_diff`、`git_log`、`git_worktree_list`、`git_branch_list`、`git_review` |
| `gitWrite` | `git_branch` 创建或切换、`git_add`、`git_commit`，提交必须列出具体文件 |
| `allowWorktreeAccess` | 允许定位已核验工作树，仍需各项操作权限 |
| `runChecks` | 允许执行项目隔离验证，还需要读取权限 |
| `gitPush` | `git_push` 仅推送到已有远端的同名分支，不提供强推或重置工具 |
| `allowAgentOrchestration` | `paseo_list_workspaces`、`paseo_list_agents`、`paseo_spawn_agent`、`paseo_send_prompt`、`paseo_get_agent_status`、`paseo_wait_agent` |

在“全局配置”中设置所有项目的默认规则（`globalRules`）。文本框均支持每行一项或用中英文逗号分隔。项目的 Provider、允许的 Agent 模式和默认 Agent 模式分别继承全局配置，填写后仅替换对应的列表，清空后恢复继承。

- Provider 列表填写 Provider 名或 `provider/model`。两级都留空时允许全部。限制具体模型时必须显式传入模型。
- Agent 模式白名单（`allowedModes`）填写 `modeId` 或 `provider/modeId`，例如 `codex/auto-review`。显式指定的模式与网关默认模式都必须在有效白名单内，否则拒绝创建。仅填写白名单不会自动选择模式。
- 默认 Agent 模式（`defaultModes`）仅在创建请求省略 `modeId` 时生效。优先匹配 `provider/modeId`，其次使用不带前缀的通用模式，均未匹配时沿用宿主策略。每个 Provider 和通用模式各限一项。例如，把 `codex/auto-review` 同时填入白名单和默认模式，网页未指定模式时就会使用该模式。自动审查不能保证所有操作都无需人工确认。
- 拒绝规则（`denyGlobs`）始终叠加内置、全局和项目规则，命中任意一条即拒绝访问。

`git_worktree_list` 必须指定 `projectId`，返回 Git 登记的工作树、分支和状态。创建工作树还需要 Git 写权限。`paseo_list_workspaces` 和 `paseo_list_agents` 可按 `projectId` 筛选，省略时只显示允许编排的项目。网关根据真实目录核验归属，包括与主仓库相互登记的工作树。工作树不会因此获得文件读写权限。

开启编排后，客户端也能查询项目中已有 Agent 的状态、最新输出并等待轮次结束。列表、状态和等待结果中的 `managedByGateway` 表示网关是否保有创建记录。只有记录有效且通过当前项目权限复核的 Agent 才能用 `paseo_send_prompt` 追加指令。

网关在数据目录的 `agents.json` 中保存最多 2000 条归属记录，不保存提示词和输出。达到上限后优先移除最早的非活跃记录。升级前丢失的记录、已移除的记录或损坏的文件不会恢复写权限。重启后首次创建或追加指令时，网关会重新统计仍在运行或等待授权的受管任务。并发默认上限为 3，等待默认超时为 30 秒。

## 管理与审计

配置、配对、撤销和审计查询均通过 Paseo RPC 完成，无 HTTP 管理接口。关闭服务后仍可从面板重新开启。升级时自动移除旧配置中的静态密钥与本地监听字段。只接受 OAuth 颁发的访问令牌。

内存和 `audit.json` 各保留最近 100 次调用。参数摘要只记录字段名，不记录正文、提示词或密钥。面板每 3 秒刷新。回收站不自动清理，恢复时先核对备份路径和当前内容。

## 安全边界

- 使用专门的系统账户和受信任的独立仓库。禁止项目重叠、符号链接、硬链接文件及特殊文件。内置拒绝规则包括 `**/.env*`、`**/*.pem`、`**/*.key`、`**/.git/config` 和 `**/node_modules/**`，同时禁止直接访问整个 Git 元数据目录。自定义规则只能追加。
- 文件工具按 UTF-8 处理，读写上限为 2 MiB，读取最多返回 64000 个字符。搜索最多扫描 5000 个条目和 16 MiB 内容。路径检查不能消除其他本地进程并发替换目录带来的竞态，不要授权其他不可信用户可写的目录。
- Git 权限独立于文件权限。项目根目录必须有独立的 `.git` 目录，关联工作树需通过双向核验。分支切换会修改工作区，推送可能包含历史中的敏感数据。拒绝规则不能清洗提交历史，也不能隔离本地 Git 配置或过滤器。
- Agent 调度是独立的高权限委托，不是受文件工具限制的进程沙箱。真实模型的读写、命令和联网权限取决于 Provider 与宿主策略。仅向可信客户端开放，优先使用隔离环境。撤销授权不会中止已经提交给宿主的工作。
- 参考 [Paseo 插件接口](https://paseo.sh/docs/plugins/reference) 和 [Gemini 网页版自定义应用说明](https://support.google.com/gemini/answer/17209137?hl=en)。

## 开源协议

本项目基于 [Apache License 2.0](./LICENSE) 开源。
