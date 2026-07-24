# Cloudflare 双协议 LLM 网关

一个运行于 Cloudflare Workers 的小型 OpenAI/Anthropic 双协议聚合网关。代码通过 GitHub 自动部署；供应商地址、上游 Key、模型路由和用户调用 Key 在管理后台运行时维护，不需要重新部署。

## 架构

```text
GitHub push
    └─ Worker 代码与静态管理界面

Cloudflare Worker Secrets
    ├─ CONFIG_ENCRYPTION_KEY   AES-256-GCM 根密钥
    ├─ TOKEN_PEPPER           Gateway Key 的 HMAC 根密钥
    └─ ADMIN_TOKEN            管理后台备用令牌

D1
    ├─ 供应商与 OpenAI/Anthropic 端点
    ├─ AES-GCM 加密后的上游 API Key
    ├─ 模型别名与路由
    ├─ Gateway Key 的 HMAC 摘要、AES-GCM 密文与模型权限
    └─ 管理操作审计记录
```

供应商 Key 使用 AES-256-GCM 加密保存。Gateway Key 同时保存 HMAC-SHA256 摘要和 AES-256-GCM 密文：日常请求只比较不可逆摘要，管理员点击“复制”时才临时解密密文，并记录审计事件。

## 支持的接口

```text
OpenAI Base URL:    https://你的域名/openai/v1
Anthropic Base URL: https://你的域名/anthropic
管理后台:           https://你的域名/admin/
模型测试页:         https://你的域名/chat/
```

| 客户端协议 | OpenAI 上游 | Anthropic 上游 |
|---|---|---|
| OpenAI Chat Completions | 原生透传（无损） | 有损转换到 Anthropic Messages |
| OpenAI Responses | 原生透传（无损） | 有损非流式转换到 Anthropic Messages |
| Anthropic Messages | 有损转换到 OpenAI Chat Completions | 原生透传（无损） |

### 转换策略：同协议无损，跨协议有损

- **原生 O 协议模型**通过 OpenAI 端点调用时**原生透传，无损**；通过 Anthropic 端点调用时**有损转换**。
- **原生 A 协议模型**通过 Anthropic 端点调用时**原生透传，无损**；通过 OpenAI 端点调用时**有损转换**。
- 每个响应都带 `x-gateway-conversion` 头：同协议为 `native (lossless)`，跨协议为 `<方向> (lossy)`。

跨协议转换是**尽力而为**：两个协议各自独有、对方没有对等语义的字段会被**丢弃**（而不是报错），并在响应头 `x-gateway-dropped-fields` 中逐一列出，便于排查。被丢弃的字段主要有：

- OpenAI→Anthropic：`seed`、`n`、`logprobs`、`logit_bias`、`frequency_penalty`、`presence_penalty`、`user`、`parallel_tool_calls`、`stream_options` 等。
- Anthropic→OpenAI：`thinking`、`top_k`、`metadata`、`mcp_servers`、`context_management` 等。

部分字段做了**尽力映射**以降低损失：`response_format`（json_object / json_schema）会转成注入到 Anthropic `system` 的 JSON 输出指令；`tool_choice: "none"` 双向互转；Anthropic 的 `thinking` 内容会以 `reasoning_content` 形式暴露在 OpenAI 响应中（含流式）。

Chat Completions ↔ Messages 支持文本、URL/Base64 图片、函数工具调用和 SSE 流式转换。跨协议的 OpenAI Responses 流式事件暂未实现；使用 `stream:false` 或 Chat Completions。

## 首次初始化

需要 Node.js 20+、pnpm 和已启用 Workers/D1 的 Cloudflare 账户：

```bash
git clone https://github.com/codycn999/cf-llm-gateway.git
cd cf-llm-gateway
corepack enable
pnpm install --frozen-lockfile
pnpm exec wrangler login
pnpm configure
```

初始化向导会：

1. 创建或连接 D1 数据库
2. 把真实 `database_id` 写入 `wrangler.jsonc`
3. 生成并设置 `CONFIG_ENCRYPTION_KEY`、`TOKEN_PEPPER` 和 `ADMIN_TOKEN`
4. 执行 D1 migration
5. 首次部署 Worker
6. 输出管理后台地址和一次性管理员令牌

`pnpm configure` 是全新实例的首次部署向导，不要在已有生产数据库上重复执行。重新生成 `CONFIG_ENCRYPTION_KEY` 会使已有供应商 Key 和 Gateway Key 密文无法解密；重新生成 `TOKEN_PEPPER` 会使已有 Gateway Key 无法通过鉴权。

初始化完成后，把更新后的 `wrangler.jsonc` 提交到 GitHub。D1 database ID 不是秘密，可以进入仓库；任何根密钥和供应商 Key 都不可以进入 Git。

## 可复现部署与项目分享

### 全新 Cloudflare 账户

分享或 Fork 仓库后，接收者只需要执行“首次初始化”中的命令。向导会创建属于接收者账户的 D1 数据库、覆盖 `wrangler.jsonc` 中账户相关的 `database_id`、生成独立 Secrets、应用全部 migrations 并首次发布。仓库中现有的 D1 ID 只属于原部署账户，其他账户不能直接使用。

安装完成后按以下顺序检查：

```bash
pnpm exec wrangler whoami
pnpm exec wrangler secret list
pnpm exec wrangler d1 migrations list DB --remote
pnpm test
pnpm typecheck
pnpm exec wrangler deploy --dry-run
```

正常结果应包括：Wrangler 已登录目标账户；Secret 列表包含 `CONFIG_ENCRYPTION_KEY`、`TOKEN_PEPPER`、`ADMIN_TOKEN`；D1 显示没有待执行 migration；测试、类型检查和部署干运行均成功。

### 已有实例继续部署

如果只是换电脑或重新克隆同一个 Cloudflare 实例：

1. 保留仓库中的 `wrangler.jsonc` 和原 D1 `database_id`。
2. 使用 `pnpm exec wrangler login` 登录原 Cloudflare 账户。
3. 不要运行 `pnpm configure`，也不要重新生成任何根密钥。
4. 执行 `pnpm install --frozen-lockfile`、`pnpm run db:migrate`、`pnpm deploy`。

> 若已启用上面的 GitHub 自动部署，正常发布用 `git push origin main` 即可（CI 会自动迁移并部署）；本节的手动 `db:migrate` + `deploy` 仅用于不经 GitHub 的临时直接部署，两者不要对同一次改动同时使用。

Cloudflare Worker Secrets 保存在 Cloudflare 账户中，不会随 Git clone 下载，也不会在控制台中重新显示明文。在同一 Worker 上继续部署时它们会保留；如果要跨账户迁移现有 D1 数据，必须事先在外部密码管理器中保存原始 `CONFIG_ENCRYPTION_KEY` 和 `TOKEN_PEPPER`，否则加密数据无法无损恢复。不要把这些值写入 README、GitHub Actions 日志或仓库文件。

### 当前参考部署配置

| 项目 | 当前值 | 新部署是否需要修改 |
|---|---|---|
| Worker 名称 | `dual-protocol-llm-gateway` | 名称冲突时修改 |
| Worker 入口 | `src/index.ts` | 否 |
| 静态资源目录 | `public`，Worker 优先路由 | 否 |
| D1 binding | `DB` | 否 |
| D1 名称 | `dual-protocol-llm-gateway` | 可修改 |
| D1 database ID | 位于 `wrangler.jsonc` | 每个新账户必须重新生成 |
| Migrations | `migrations/0001` 至 `0004` | 否，必须全部应用 |
| Compatibility date | `2026-07-20` | 一般不修改 |
| Placement | `aws:ap-southeast-1` | 可按上游位置调整 |
| 当前 workers.dev 地址 | `https://dual-protocol-llm-gateway.codycn999.workers.dev` | 每个账户不同 |

### 运行时变量和 Secrets

| 名称 | 类型 | 必需 | 作用 |
|---|---|---:|---|
| `CONFIG_ENCRYPTION_KEY` | Secret | 是 | Base64URL 32 字节根密钥，加密供应商 Key 和可恢复 Gateway Key |
| `TOKEN_PEPPER` | Secret | 是 | Gateway Key HMAC-SHA256 根密钥 |
| `ADMIN_TOKEN` | Secret | 建议 | 未启用 Cloudflare Access 时的管理后台备用令牌 |
| `ADMIN_EMAILS` | Variable/Secret | 可选 | Cloudflare Access 管理员邮箱允许列表，逗号分隔 |
| `CF_ACCESS_TEAM_DOMAIN` | Variable/Secret | 可选 | Cloudflare Access 团队域名 |
| `CF_ACCESS_AUD` | Variable/Secret | 可选 | Cloudflare Access 应用 Audience Tag |

### Git 版本发布清单

项目使用 Git 维护，默认发布分支为 `main`。本地改动只有在 commit 并 push 后才会进入可分享的版本历史和 GitHub 自动部署流程：

```bash
pnpm test
pnpm typecheck
pnpm exec wrangler deploy --dry-run
git status
git add -A
git diff --cached
git commit -m "描述本次改动"
git push origin main
```

执行 commit 前必须检查 `git diff --cached`，确认没有 `.dev.vars`、`.env`、API Key、管理员令牌、根密钥、数据库导出或日志文件。仓库的 `.gitignore` 已排除常见本地密钥文件、Wrangler 状态目录、依赖和构建产物。

## 管理后台

访问：

```text
https://你的域名/admin/
```

如果尚未配置 Cloudflare Access，输入初始化向导显示的 `ADMIN_TOKEN`。管理后台支持：

- 新增、编辑和停用供应商
- 每个供应商分别配置 OpenAI、Anthropic 两个 Base URL 和 Key
- 供应商 Key 仅显示末四位，编辑留空表示保持不变
- 添加公开模型别名与真实上游模型
- 测试端点连通性并发现模型；Anthropic 连接测试使用不触发推理的参数校验请求，兼容端点未提供模型目录时可回退到同一供应商的 OpenAI 端点
- **OpenAI 端点能力探测**：对 openai 端点点击"测试连接"时，网关会用空请求体分别探测 `/chat/completions` 与 `/responses`（不消耗 token：404/405/501 视为不支持，其余状态码视为存在），并把结果持久化后在供应商卡片上标记为 `Chat + Responses` / `仅 Chat` / `仅 Responses` / `端点未检测`。这样可提前发现某些 OpenAI 兼容上游（如 DeepSeek、Ollama）没有 Responses API
- 创建、复制、分配模型权限和撤销用户调用 Key
- 查看最近 50 条管理操作

供应商停用和 Gateway Key 撤销会立即写入 D1，不需要重新部署。

## 模型测试页

访问 `https://你的域名/chat/`，输入或选择管理后台创建的 Gateway Key，即可加载该 Key 有权使用的模型并进行多轮对话测试。页面支持 System Prompt、可选 Temperature、最大输出 Token、SSE 流式显示、停止生成与清空上下文。Temperature 默认不发送，以兼容弃用该参数的推理模型。Gateway Key 仅在当前浏览器标签页的 `sessionStorage` 中缓存；上游供应商 Key 不会发送到浏览器。

### 推荐使用 Cloudflare Access

生产环境建议对自定义域名的 `/admin/*` 建立 Cloudflare Access 策略，并设置以下运行时值：

```text
ADMIN_EMAILS            admin@example.com,ops@example.com
CF_ACCESS_TEAM_DOMAIN   https://你的团队.cloudflareaccess.com
CF_ACCESS_AUD           Access 应用的 Audience Tag
```

可以在 Worker 的 `Settings → Variables & Secrets` 中配置。Worker 使用 Cloudflare Access 公钥验证 `Cf-Access-Jwt-Assertion` 的 RS256 签名、issuer 和 audience，再检查邮件允许列表；不会信任可由客户端伪造的身份头。`ADMIN_TOKEN` 可以保留为应急入口，也可以在确认 Access 正常后删除。

## GitHub 自动部署

在 Cloudflare `Workers & Pages → Worker → Settings → Builds` 连接 GitHub 仓库：

```text
Production branch: main
构建命令:          无
部署命令:          npx wrangler d1 migrations apply DB --remote && npx wrangler deploy
版本命令:          npx wrangler versions upload
非生产分支构建:    已禁用
Root directory:    仓库根目录时留空
```

Worker 名称必须与 `wrangler.jsonc` 中的 `name` 一致：

```text
dual-protocol-llm-gateway
```

部署命令里先执行 `wrangler d1 migrations apply DB --remote` 再 `wrangler deploy`，因此**推送到 `main` 会自动“先迁移、后部署”**：迁移是幂等的（已应用的自动跳过），新增 migration 会在部署前应用，避免代码与数据库结构不同步。要求构建使用的 API 令牌具备 **D1 编辑** 权限（自动生成的 Workers 构建令牌通常已包含）。

采用自动部署后，日常发布**只需 `git push origin main`**，不要再本地 `pnpm deploy`，以免重复部署。GitHub 更新只应用代码、前端和数据库结构迁移，不会覆盖 D1 中的供应商配置数据，也不会把 Cloudflare Secrets 写入仓库。

## 双账号部署（同一仓库触发两个 Cloudflare 账号）

同一个 GitHub 仓库可以同时部署到两个独立的 Cloudflare 账号，`git push origin main` 一次即可让两个账号各自部署。两边共享代码、前端和数据库**结构**，但各用自己的 D1，供应商配置、上游 Key、用户 Key 等**运行时数据互不相通**。

- **账号 A（仓库所在的 GitHub 账户）**：用 Cloudflare Workers Builds 部署（见上一节「GitHub 自动部署」），命令**不带** `--env`。
- **账号 B（第二个 Cloudflare 账号）**：用仓库里的 GitHub Actions 工作流 [`.github/workflows/deploy-acct2.yml`](.github/workflows/deploy-acct2.yml) 部署，命令带 `--env acct2`。

> **为什么账号 B 不能也用 Workers Builds？** 一个 GitHub 账号上「Cloudflare Workers and Pages」App 只能安装一份，而一份安装只能绑定一个 Cloudflare 账号。仓库所在 GitHub 账户的这份安装已被账号 A 占用，账号 B 无法复用，所以第二个账号改用 GitHub Actions + 该账号的 API Token 直接调 Cloudflare 部署，完全绕开 GitHub App 绑定限制。

配置模型：`wrangler.jsonc` 顶层是账号 A，`env.acct2` 是账号 B。`assets`、`d1_databases`、`secrets` 是 environment 不继承的键，必须在 `env.acct2` 中重复声明；`main`、`compatibility_date`、`placement`、`observability` 由顶层继承。

```jsonc
{
  "name": "dual-protocol-llm-gateway",
  "d1_databases": [{ "binding": "DB", "database_id": "账号A的D1 ID", ... }],
  "env": {
    "acct2": {
      "name": "dual-protocol-llm-gateway",
      "assets": { "directory": "./public", "binding": "ASSETS", "run_worker_first": true },
      "d1_databases": [{ "binding": "DB", "database_id": "账号B的D1 ID", ... }],
      "secrets": { "required": ["CONFIG_ENCRYPTION_KEY", "TOKEN_PEPPER"] }
    }
  }
}
```

### 账号 B 一次性初始化

1. **创建账号 B 的 D1**：登录**账号 B**（`wrangler login`），执行 `wrangler d1 create dual-protocol-llm-gateway`，把输出的 `database_id` 填进 `wrangler.jsonc` 的 `env.acct2.d1_databases[0].database_id`，提交并推送。D1 ID 不是密钥，可进仓库。
2. **配置账号 B 的 Secrets**（登录账号 B 时执行，值须与账号 A 各自独立、不进仓库；若提示 Worker 不存在则选择创建）：

   ```bash
   wrangler secret put CONFIG_ENCRYPTION_KEY --env acct2
   wrangler secret put TOKEN_PEPPER --env acct2
   wrangler secret put ADMIN_TOKEN --env acct2
   ```
3. **建账号 B 的 Cloudflare API Token 并加为仓库 Secret**：在账号 B 的 Cloudflare `My Profile → API Tokens → Create Custom Token`，权限 `Workers Scripts: Edit`、`D1: Edit`、`Account Settings: Read`，账户资源仅选账号 B。然后把它加为仓库的 Actions Secret：

   ```bash
   gh secret set CLOUDFLARE_API_TOKEN_ACCT2 -R <owner>/<repo>
   ```

   工作流里的 `CLOUDFLARE_ACCOUNT_ID` 内联为账号 B 的 Account ID（非机密）。首次推送时工作流会先跑 `migrations apply --env acct2` 建好账号 B 的表结构，再 `deploy --env acct2`。

`pnpm-workspace.yaml` 里的 `allowBuilds` 允许 `esbuild`/`sharp`/`workerd` 运行安装脚本，否则 CI（以及本地）的 `pnpm install --frozen-lockfile` 会因构建脚本被拦截而失败。

## 手动数据库操作

查看迁移：

```bash
pnpm exec wrangler d1 migrations list DB --remote
```

应用迁移：

```bash
pnpm run db:migrate
```

不要通过 SQL 直接写入供应商 Key；只有管理 API 会执行正确的 AES-GCM 加密和关联数据绑定。

## 客户端示例

OpenAI SDK：

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://你的域名/openai/v1",
    api_key="sk-gw-管理后台生成的Key",
)

result = client.chat.completions.create(
    model="sonnet-main",
    messages=[{"role": "user", "content": "你好"}],
)
print(result.choices[0].message.content)
```

Anthropic SDK：

```python
from anthropic import Anthropic

client = Anthropic(
    base_url="https://你的域名/anthropic",
    api_key="sk-gw-管理后台生成的Key",
)

result = client.messages.create(
    model="gpt-main",
    max_tokens=1024,
    messages=[{"role": "user", "content": "你好"}],
)
print(result.content[0].text)
```

## 安全边界

- 管理 API 只接受 Cloudflare Access 允许邮箱或 `ADMIN_TOKEN`。
- Base URL 必须是公开 HTTPS 地址，禁止凭据、查询参数、fragment、localhost 和常见内网地址。
- 供应商 Key 使用随机 nonce 的 AES-256-GCM，并绑定供应商 ID、协议和密钥版本作为关联数据。
- Gateway Key 使用 HMAC-SHA256 摘要鉴权，并使用随机 nonce 的 AES-256-GCM 加密供管理员复制；复制操作需要管理员认证并写入审计记录。
- 管理 API 不返回供应商 Key 密文或完整明文。
- 日志和审计记录不保存 prompt、模型响应或任何 API Key。
- 生产环境仍建议启用 Cloudflare WAF 和 Rate Limiting。

## 本地验证

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm exec wrangler deploy --dry-run
```

本地开发需要创建本地 D1 与 `.dev.vars`。`.dev.vars` 已被 `.gitignore` 排除，任何真实 Key 都不得提交。
