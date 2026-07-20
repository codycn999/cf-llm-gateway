# Cloudflare 双协议大模型网关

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
    ├─ 只保存 HMAC 的用户调用 Key
    └─ 管理操作审计记录
```

供应商 Key 必须可在转发时恢复，因此使用 AES-256-GCM 加密；用户 Gateway Key 不需要恢复，数据库只保存 HMAC-SHA256，明文只在创建时显示一次。

## 支持的接口

```text
OpenAI Base URL:    https://你的域名/openai/v1
Anthropic Base URL: https://你的域名/anthropic
管理后台:           https://你的域名/admin/
```

| 客户端协议 | OpenAI 上游 | Anthropic 上游 |
|---|---|---|
| OpenAI Chat Completions | 原生透传 | 转换到 Anthropic Messages |
| OpenAI Responses | 原生透传 | 非流式转换到 Anthropic Messages |
| Anthropic Messages | 转换到 OpenAI Chat Completions | 原生透传 |

Chat Completions ↔ Messages 支持文本、URL/Base64 图片、函数工具调用和 SSE 流式转换。跨协议的 OpenAI Responses 流式事件暂未实现；使用 `stream:false` 或 Chat Completions。

## 首次初始化

需要 Node.js 20+ 和 Cloudflare 账户：

```bash
npm install
npx wrangler login
npm run configure
```

初始化向导会：

1. 创建或连接 D1 数据库
2. 把真实 `database_id` 写入 `wrangler.jsonc`
3. 生成并设置加密根密钥、Token Pepper 和管理员令牌
4. 执行 D1 migration
5. 首次部署 Worker
6. 输出管理后台地址和一次性管理员令牌

`npm run configure` 是首次部署向导，不要在已有生产数据库上重复执行。重新生成 `CONFIG_ENCRYPTION_KEY` 会使已有供应商密文无法解密，重新生成 `TOKEN_PEPPER` 会使已有 Gateway Key 失效。

初始化完成后，把更新后的 `wrangler.jsonc` 提交到 GitHub。D1 database ID 不是秘密，可以进入仓库；任何根密钥和供应商 Key 都不可以进入 Git。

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
- 测试 `/models` 连通性并发现模型
- 创建、查看和撤销用户调用 Key
- 查看最近 50 条管理操作

供应商停用和 Gateway Key 撤销会立即写入 D1，不需要重新部署。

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
Build command:     留空
Deploy command:    npx wrangler deploy
Root directory:    仓库根目录时留空
```

Worker 名称必须与 `wrangler.jsonc` 中的 `name` 一致：

```text
dual-protocol-llm-gateway
```

GitHub 更新只部署代码和管理前端，不会覆盖 D1 中的供应商配置，也不会把 Cloudflare Secrets 写入仓库。

## 手动数据库操作

查看迁移：

```bash
npx wrangler d1 migrations list DB --remote
```

应用迁移：

```bash
npm run db:migrate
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
- Gateway Key 使用 HMAC-SHA256 存储，无法从数据库恢复。
- 管理 API 不返回供应商 Key 密文或完整明文。
- 日志和审计记录不保存 prompt、模型响应或任何 API Key。
- 生产环境仍建议启用 Cloudflare WAF 和 Rate Limiting。

## 本地验证

```bash
npm install
npm run typecheck
npm test
npx wrangler deploy --dry-run
```

本地开发需要创建本地 D1 与 `.dev.vars`。`.dev.vars` 已被 `.gitignore` 排除，任何真实 Key 都不得提交。
