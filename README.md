# Paseo MCP Gateway

把选定目录、Git 仓库和 Paseo 任务开放给本机 MCP 客户端。默认地址为 `http://127.0.0.1:6768/mcp`。初始项目列表为空，新项目的七项权限均关闭。

## 本地构建与测试

需要 Node.js 20 或以上版本，建议使用 Node.js 22 的最新补丁版本、npm 和支持 `git switch` 的 Git。以下命令在项目根目录执行。

```bash
npm install
npm run typecheck
npm run build
npm test
```

测试使用临时仓库和随机回环端口，不推送代码，也不调用付费模型。要单独启动 Mock 服务，执行：

```bash
npm start
```

首次启动生成 `.gateway/config.json` 和 `.gateway/admin.token`。用本机编辑器打开配置，保留自动生成的 `server.authToken`，把下列示例合并进 `projects` 数组。换成已存在的绝对路径，再重启 Mock。不要让项目目录包含网关数据目录。

```json
{
  "id": "demo",
  "name": "只读示例",
  "rootPath": "/home/user/dev/js/demo",
  "permissions": {
    "fsRead": true,
    "gitRead": true,
    "allowAgentOrchestration": true
  },
  "allowedProviders": ["mock/echo"]
}
```

先调用 `list_allowed_projects`，再用 `paseo_spawn_agent` 发送下列参数。用返回的 `agentId` 调用 `paseo_wait_agent`，应收到模拟回显。Mock 不创建工作树。按下 Ctrl+C 停止，避免与真实插件争用端口。

```json
{"projectId":"demo","provider":"mock","model":"echo","prompt":"测试连接"}
```

## 接入 Paseo

目标版本为 Paseo 0.21.1。先在受信任的 Daemon 上启用插件。构建会把 `manifest.json` 转成 Paseo 要求的 `paseo-plugin.json`，生成两个运行时入口及分离的客户端、服务端和共享源码。按路径安装，保留父目录的依赖。

```bash
paseo plugin install "$PWD/dist/plugin"
paseo plugin ls
```

状态应为 `running`。打开设置中的插件页面，进入 MCP Gateway。添加项目，填入真实绝对路径，选择权限，点击保存。监听失败时修改端口后保存。每次插件启动后，首次调度前需要打开一次面板，让服务端取得当前主机的 Paseo SDK 上下文。

修改源码后执行：

```bash
npm run build
paseo plugin reload paseo-mcp-gateway
paseo plugin logs paseo-mcp-gateway
```

真实插件默认使用 `~/.paseo-mcp-gateway`。可通过 Daemon 环境变量 `PASEO_GATEWAY_DIR` 指定独立目录。不同实例不能共用数据目录或端口。

## 连接 Gemini CLI

面板中的“复制 Gemini 配置”会复制包含真实密钥的配置。将其合并到用户级 `~/.gemini/settings.json`，保留其他服务和设置，不要提交到仓库。也可以手工使用以下模板：

```json
{
  "mcpServers": {
    "paseo-gateway": {
      "httpUrl": "http://127.0.0.1:6768/mcp",
      "headers": {
        "Authorization": "Bearer <替换为面板中的 Token>"
      },
      "timeout": 130000
    }
  }
}
```

重启 Gemini CLI，运行 `/mcp` 检查连接，再请求列出授权项目。使用 Streamable HTTP 及其 SSE 响应，不使用旧式独立的 `/sse` 路由。密钥重置后需同步更新客户端。回环地址指向客户端所在机器，远程使用需要独立的受信任隧道，不要把端口直接暴露到公网。

## 工具与权限

| 权限 | 工具与限制 |
| --- | --- |
| 无项目权限 | 通过鉴权即可调用 `list_allowed_projects` 和 `paseo_list_providers`，前者包含绝对路径 |
| `fsRead` | `fs_list_dir`、`fs_read_file`、`fs_search`，支持行范围、简单通配符及 RE2 正则 |
| `fsWrite` | `fs_write_file` 新建或覆盖，`fs_edit_file` 只替换唯一匹配 |
| `fsDelete` | `fs_delete_file` 先备份至 `.trash/<时间戳>/<项目 ID>/`，`fs_move_file` 还需要写权限 |
| `gitRead` | `git_status`、`git_diff`、`git_log`、`git_branch` 列表 |
| `gitWrite` | `git_branch` 创建或切换、`git_add`、`git_commit`，未指定文件时提交允许的已跟踪变更 |
| `gitPush` | `git_push` 仅推送到已有远端的同名分支，不提供强推或重置工具 |
| `allowAgentOrchestration` | `paseo_spawn_agent`、`paseo_send_prompt`、`paseo_get_agent_status`、`paseo_wait_agent` |

允许列表填写 Provider 名或 `provider/model`，逗号分隔，留空允许全部。限制具体模型时必须显式传入模型。并发默认上限为 3，等待默认超时为 30 秒。仅可操作本次启动后网关创建的任务，重启会丢失任务映射，不会自动终止已有任务。创建工作树还需要 Git 写权限。

## 管理与审计

面板通过 Paseo RPC 调用管理逻辑，即使关闭监听也能重新打开。内部 REST 与 MCP 共用监听地址，但必须使用 `admin.token` 中的独立管理凭证作为 Bearer，禁止交给外部模型。

| 请求 | 用途 |
| --- | --- |
| `GET /admin/config` | 获取配置和运行状态 |
| `PUT /admin/config` | 提交完整配置对象，保留当前密钥 |
| `POST /admin/reset-token` | 轮换 MCP 密钥 |
| `GET /admin/logs` | 查询最近 100 条记录 |

内存和 `audit.json` 各保留最近 100 次调用。参数摘要只记录字段名，不记录正文、提示词或密钥。面板每 3 秒刷新。回收站不自动清理，恢复时先核对备份路径和当前内容。

## 安全边界

- 使用专门的系统账户和受信任的独立仓库。禁止项目重叠、符号链接、硬链接文件及特殊文件。内置拒绝规则包括 `**/.env*`、`**/*.pem`、`**/*.key`、`**/.git/config` 和 `**/node_modules/**`，同时禁止直接访问整个 Git 元数据目录。自定义规则只能追加。
- 文件工具按 UTF-8 处理，读写上限为 2 MiB，读取最多返回 64000 个字符。搜索最多扫描 5000 个条目和 16 MiB 内容。路径检查不能消除其他本地进程并发替换目录带来的竞态，不要授权其他不可信用户可写的目录。
- Git 权限独立于文件权限。仅支持根目录中有独立 `.git` 目录的仓库。分支切换会修改工作区，推送可能包含历史中的敏感数据。拒绝规则不能清洗提交历史，也不能隔离本地 Git 配置或过滤器。
- Agent 调度是独立的高权限委托，不是受文件工具限制的进程沙箱。真实模型的读写、命令和联网权限取决于 Provider 与宿主策略。仅向可信客户端开放，优先使用隔离环境。撤销授权不会中止已经提交给宿主的工作。
- 参考 [Paseo 插件接口](https://paseo.sh/docs/plugins/reference) 和 [Gemini CLI 的 MCP 配置](https://geminicli.com/docs/tools/mcp-server/)。
