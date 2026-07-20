import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";

const rl = createInterface({ input, output });
const wranglerPath = new URL("../wrangler.jsonc", import.meta.url);
const wranglerCli = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

async function ask(label, fallback = "") {
  const suffix = fallback ? ` [${fallback}]` : "";
  const value = (await rl.question(`${label}${suffix}: `)).trim();
  return value || fallback;
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [wranglerCli, ...args], {
    encoding: "utf8",
    stdio: options.input ? ["pipe", "pipe", "pipe"] : "pipe",
    input: options.input ? `${options.input}\n` : undefined,
  });
  const combined = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (options.show !== false) process.stdout.write(combined);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`wrangler ${args.join(" ")} 执行失败。`);
  return combined;
}

function randomValue(prefix = "", size = 32) {
  return `${prefix}${randomBytes(size).toString("base64url")}`;
}

function copyToClipboard(value) {
  const candidates = process.platform === "win32"
    ? [["clip.exe", []]]
    : process.platform === "darwin"
      ? [["pbcopy", []]]
      : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]]];

  for (const [command, args] of candidates) {
    const result = spawnSync(command, args, {
      input: value,
      encoding: "utf8",
      stdio: ["pipe", "ignore", "ignore"],
    });
    if (result.status === 0) return true;
  }
  return false;
}

function updateWrangler(databaseName, databaseId) {
  const config = JSON.parse(readFileSync(wranglerPath, "utf8"));
  config.d1_databases = [{
    binding: "DB",
    database_name: databaseName,
    database_id: databaseId,
    migrations_dir: "migrations",
  }];
  writeFileSync(wranglerPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

console.log("\nLLM Gateway · Cloudflare 初始化\n");
console.log("该向导创建或连接 D1，设置三枚根密钥，执行迁移并首次部署。供应商信息以后在网页后台维护。\n");

const databaseName = await ask("D1 数据库名称", "dual-protocol-llm-gateway");
let databaseId = await ask("已有 D1 database_id（没有则留空）");

if (!databaseId) {
  console.log("\n正在创建 D1 数据库……\n");
  const created = run(["d1", "create", databaseName]);
  const explicit = /database_id[\s=:]+["']?([0-9a-f-]{36})/i.exec(created);
  const anyUuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.exec(created);
  databaseId = explicit?.[1] || anyUuid?.[0] || "";
  if (!databaseId) throw new Error("无法从 Wrangler 输出识别 database_id，请在 Cloudflare D1 页面复制后重新运行向导。");
}
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(databaseId)) {
  throw new Error("database_id 不是有效 UUID。");
}

updateWrangler(databaseName, databaseId);

const encryptionKey = randomValue();
const tokenPepper = randomValue();
const adminToken = randomValue("adm_", 24);

console.log("\n正在应用 D1 数据库迁移……\n");
run(["d1", "migrations", "apply", databaseName, "--remote"]);

console.log("\n正在设置 Worker Secrets……\n");
run(["secret", "bulk"], {
  input: JSON.stringify({
    CONFIG_ENCRYPTION_KEY: encryptionKey,
    TOKEN_PEPPER: tokenPepper,
    ADMIN_TOKEN: adminToken,
  }),
  show: false,
});
console.log("3 个 Worker Secrets 已一次性设置完成。");

console.log("\n正在部署 Worker……\n");
const deployed = run(["deploy"]);
const urls = deployed.match(/https:\/\/[^\s]+/g) ?? [];
const workerUrl = urls.find((url) => url.includes("workers.dev"))?.replace(/[),.;]+$/, "");

rl.close();
console.log("\n初始化完成。管理员令牌只在这里显示，请立即保存：\n");
const tokenCopied = copyToClipboard(adminToken);
console.log(tokenCopied
  ? "Admin Token: 已复制到系统剪贴板（日志中不显示明文）"
  : `Admin Token: ${adminToken}`);
console.log(`Admin URL:   ${workerUrl ? `${workerUrl}/admin/` : "https://你的域名/admin/"}`);
console.log("\n供应商与用户调用 Key 均在管理后台创建。请将更新后的 wrangler.jsonc 提交到 GitHub。\n");
