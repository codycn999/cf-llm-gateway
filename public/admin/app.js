const state = {
  token: sessionStorage.getItem("gateway-admin-token") || "",
  providers: [],
  keys: [],
  audit: [],
  modelCatalogs: { openai: [], anthropic: [] },
  createdKey: null,
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const dialogs = {
  login: $("#loginDialog"),
  provider: $("#providerDialog"),
  key: $("#keyDialog"),
  keyScope: $("#keyScopeDialog"),
  secret: $("#secretDialog"),
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
  })[character]);
}

function formatDate(timestamp) {
  if (!timestamp) return "—";
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(timestamp * 1000));
}

function toast(message, type = "success") {
  const element = document.createElement("div");
  element.className = `toast ${type}`;
  element.textContent = message;
  $("#toastRegion").append(element);
  setTimeout(() => element.remove(), 3800);
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  if (state.token) headers.set("authorization", `Bearer ${state.token}`);
  if (options.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(path, { ...options, headers });
  let payload = {};
  try { payload = await response.json(); } catch { /* empty body */ }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || payload?.message || "请求失败");
    error.status = response.status;
    error.payload = payload;
    throw error;
  }
  return payload;
}

async function authenticate() {
  try {
    const session = await api("/admin/api/session");
    $("#connectionLabel").textContent = session.identity?.email || "管理员已连接";
    $(".status-dot").classList.add("online");
    $("#logoutButton").hidden = !state.token;
    dialogs.login.close();
    await refreshAll();
  } catch (error) {
    $(".status-dot").classList.remove("online");
    $("#connectionLabel").textContent = "需要登录";
    if (!dialogs.login.open) dialogs.login.showModal();
    if (state.token) $("#loginError").textContent = error.message;
  }
}

async function refreshAll() {
  const [providers, keys, audit] = await Promise.all([
    api("/admin/api/providers"),
    api("/admin/api/gateway-keys"),
    api("/admin/api/audit"),
  ]);
  state.providers = providers.providers || [];
  state.keys = keys.keys || [];
  state.audit = audit.events || [];
  render();
}

function render() {
  const activeProviders = state.providers.filter((provider) => provider.enabled);
  $("#providerCount").textContent = String(activeProviders.length);
  $("#modelCount").textContent = String(activeProviders.flatMap((provider) => provider.models.filter((model) => model.enabled)).length);
  $("#keyCount").textContent = String(state.keys.filter((key) => key.enabled).length);
  renderProviders();
  renderKeys();
  renderAudit();
}

function capabilitySummary(chat, responses) {
  const unknown = (value) => value === null || value === undefined;
  if (unknown(chat) || unknown(responses)) return { text: "检测未完成", cls: "unknown" };
  if (chat && responses) return { text: "Chat + Responses", cls: "both" };
  if (chat) return { text: "仅 Chat", cls: "chat" };
  if (responses) return { text: "仅 Responses", cls: "responses" };
  return { text: "均不支持", cls: "none" };
}

function protocolDot(protocol) {
  const map = {
    anthropic: { cls: "anthropic", label: "Anthropic 协议" },
    openai: { cls: "openai", label: "OpenAI 协议" },
  };
  const info = map[protocol] || { cls: "unknown", label: protocol };
  return `<span class="proto-dot ${info.cls}" title="${escapeHtml(info.label)}" aria-label="${escapeHtml(info.label)}"></span>`;
}

function capabilityDot(endpoint) {
  // Only OpenAI upstreams carry the chat/responses distinction; render an empty
  // slot for others so the “测试连接” button lines up across every row.
  if (endpoint.protocol !== "openai") {
    return `<span class="cap-dot placeholder" aria-hidden="true"></span>`;
  }
  if (!endpoint.capabilitiesCheckedAt) {
    return `<span class="cap-dot unknown" title="端点未检测：点击“测试连接”检测该上游支持哪些 OpenAI 端点。" aria-label="端点未检测"></span>`;
  }
  const { text, cls } = capabilitySummary(endpoint.supportsChat, endpoint.supportsResponses);
  const title = cls === "unknown"
    ? "部分端点未能探测，请重试“测试连接”"
    : `端点支持：${text}`;
  return `<span class="cap-dot ${cls}" title="${escapeHtml(title)}" aria-label="${escapeHtml(text)}"></span>`;
}

function renderProviders() {
  const grid = $("#providerGrid");
  if (!state.providers.length) {
    grid.innerHTML = `<div class="empty"><strong>尚未添加供应商</strong>添加第一个上游地址和模型路由后，调用接口即可开始工作。</div>`;
    return;
  }
  grid.innerHTML = state.providers.map((provider) => `
    <article class="provider-card ${provider.enabled ? "" : "disabled"}">
      <div class="provider-top">
        <div><h3>${escapeHtml(provider.name)}</h3><span class="provider-meta">${provider.models.length} 个模型路由</span></div>
        <span class="badge ${provider.enabled ? "live" : ""}">${provider.enabled ? "● 运行中" : "已停用"}</span>
      </div>
      <div class="endpoint-list">
        ${provider.endpoints.map((endpoint) => `
          <div class="endpoint-item">
            ${protocolDot(endpoint.protocol)}
            <span class="endpoint-url" title="${escapeHtml(endpoint.baseUrl)}">${escapeHtml(endpoint.baseUrl)} · ${escapeHtml(endpoint.apiKeyHint)}</span>
            ${capabilityDot(endpoint)}
            <button class="mini-action" data-test-provider="${provider.id}" data-protocol="${endpoint.protocol}" type="button">测试连接</button>
          </div>
        `).join("")}
      </div>
      <div class="model-chips">
        ${provider.models.map((model) => `<span class="model-chip" title="${escapeHtml(model.upstream)} · ${model.nativeProtocol}">${escapeHtml(model.alias)}</span>`).join("")}
      </div>
      <div class="provider-actions">
        ${provider.enabled ? `<button class="button ghost small" data-disable-provider="${provider.id}" type="button">停用</button>` : ""}
        <button class="button secondary small" data-edit-provider="${provider.id}" type="button">编辑设置</button>
      </div>
    </article>
  `).join("");
}

function renderKeys() {
  const body = $("#keysBody");
  body.innerHTML = state.keys.length ? state.keys.map((key) => `
    <tr>
      <td><strong>${escapeHtml(key.name)}</strong></td>
      <td><code>${escapeHtml(key.prefix)}…${escapeHtml(key.hint.slice(-4))}</code></td>
      <td><span class="scope-summary" title="${escapeHtml(keyScopeTitle(key))}">${key.allowAllModels ? "全部模型" : `${key.modelIds.length} 个模型`}</span></td>
      <td><span class="badge ${key.enabled ? "live" : ""}">${key.enabled ? "有效" : "已撤销"}</span></td>
      <td class="muted">${formatDate(key.lastUsedAt)}</td>
      <td class="muted">${formatDate(key.createdAt)}</td>
      <td><div class="key-actions">
        ${key.enabled ? `<button class="mini-action" data-copy-gateway-key="${key.id}" type="button" ${key.recoverable ? "" : 'disabled title="旧 Key 无法恢复，请创建替代 Key"'}>复制</button><button class="mini-action" data-edit-key-scope="${key.id}" type="button">权限</button><button class="danger-link" data-revoke-key="${key.id}" type="button">撤销</button>` : ""}
      </div></td>
    </tr>
  `).join("") : `<tr><td colspan="7" class="muted">尚未创建调用 Key。</td></tr>`;
}

function activeModels() {
  return state.providers
    .filter((provider) => provider.enabled)
    .flatMap((provider) => provider.models
      .filter((model) => model.enabled)
      .map((model) => ({ ...model, providerName: provider.name })));
}

function keyScopeTitle(key) {
  if (key.allowAllModels) return "允许使用全部当前及未来模型";
  const aliases = activeModels()
    .filter((model) => key.modelIds.includes(model.id))
    .map((model) => model.alias);
  return aliases.length ? aliases.join("、") : "未选择可用模型";
}

function renderModelPermissions(containerId, selectedIds = []) {
  const container = $(`#${containerId}`);
  const selected = new Set(selectedIds);
  const models = activeModels();
  container.innerHTML = models.length ? models.map((model) => `
    <label class="permission-item" title="${escapeHtml(model.providerName)} · ${escapeHtml(model.upstream)}">
      <input type="checkbox" value="${escapeHtml(model.id)}" ${selected.has(model.id) ? "checked" : ""}>
      <span>${escapeHtml(model.alias)}</span>
    </label>
  `).join("") : `<div class="muted">暂无可授权的模型。</div>`;
}

function scopeValue(name) {
  return $(`input[name="${name}"]:checked`)?.value || "all";
}

function updateScopePicker(name, containerId) {
  $(`#${containerId}`).hidden = scopeValue(name) === "all";
}

function selectedModelIds(containerId) {
  return $$(`input[type="checkbox"]:checked`, $(`#${containerId}`)).map((input) => input.value);
}

function openKeyDialog() {
  $("#keyForm").reset();
  $("#keyError").textContent = "";
  renderModelPermissions("keyModelPermissions");
  updateScopePicker("keyScope", "keyModelPermissions");
  dialogs.key.showModal();
}

function openKeyScopeDialog(key) {
  $("#keyScopeForm").reset();
  $("#scopeKeyId").value = key.id;
  $("#scopeKeyName").textContent = `${key.name} · ${key.prefix}…${key.hint.slice(-4)}`;
  $("#keyScopeError").textContent = "";
  $(`input[name="editKeyScope"][value="${key.allowAllModels ? "all" : "selected"}"]`).checked = true;
  renderModelPermissions("editKeyModelPermissions", key.modelIds);
  updateScopePicker("editKeyScope", "editKeyModelPermissions");
  dialogs.keyScope.showModal();
}

function renderAudit() {
  const labels = {
    "provider.created": "创建供应商",
    "provider.updated": "更新供应商",
    "provider.disabled": "停用供应商",
    "gateway_key.created": "创建调用 Key",
    "gateway_key.revealed": "复制调用 Key",
    "gateway_key.scope_updated": "更新 Key 模型权限",
    "gateway_key.revoked": "撤销调用 Key",
  };
  $("#auditBody").innerHTML = state.audit.length ? state.audit.map((event) => `
    <tr>
      <td class="muted">${formatDate(event.created_at)}</td>
      <td>${escapeHtml(labels[event.action] || event.action)}</td>
      <td><code>${escapeHtml(event.target_id || event.target_type)}</code></td>
      <td class="muted">${escapeHtml(event.actor)}</td>
    </tr>
  `).join("") : `<tr><td colspan="4" class="muted">暂无操作记录。</td></tr>`;
}

function endpointToggle(protocol) {
  const checkbox = $(`#${protocol}Enabled`);
  const fieldset = checkbox.closest("fieldset");
  fieldset.classList.toggle("enabled", checkbox.checked);
  $$(`input, select, button`, fieldset).filter((input) => input !== checkbox).forEach((input) => { input.disabled = !checkbox.checked; });
  updateProtocolOptions();
}

function updateProtocolOptions() {
  const active = ["openai", "anthropic"].filter((protocol) => $(`#${protocol}Enabled`).checked);
  $$(".model-protocol").forEach((select) => {
    const current = select.value;
    select.innerHTML = active.map((protocol) => `<option value="${protocol}">${protocol}</option>`).join("");
    if (active.includes(current)) select.value = current;
  });
  updateModelCatalogs();
}

function updateModelCatalogs() {
  for (const protocol of ["openai", "anthropic"]) {
    $(`#modelCatalog-${protocol}`).innerHTML = state.modelCatalogs[protocol]
      .map((model) => `<option value="${escapeHtml(model)}"></option>`).join("");
  }
  $$(".model-row").forEach((row) => {
    const protocol = $(".model-protocol", row).value || "openai";
    const input = $(".model-upstream", row);
    input.setAttribute("list", `modelCatalog-${protocol}`);
    input.placeholder = state.modelCatalogs[protocol].length
      ? "从列表选择或手工输入"
      : "先拉取模型或手工输入模型 ID";
  });
}

function addModelRow(model = {}) {
  const row = document.createElement("div");
  row.className = "model-row";
  row.innerHTML = `
    <label><span>公开别名</span><input class="model-alias" maxlength="160" required placeholder="sonnet-main" value="${escapeHtml(model.alias || "")}"></label>
    <label><span>真实模型</span><input class="model-upstream" maxlength="200" required autocomplete="off" value="${escapeHtml(model.upstream || "")}"></label>
    <label><span>原生协议</span><select class="model-protocol"></select></label>
    <button class="remove-model" type="button" aria-label="删除模型">×</button>
  `;
  $("#modelRows").append(row);
  updateProtocolOptions();
  if (model.nativeProtocol) $(".model-protocol", row).value = model.nativeProtocol;
}

function openProviderDialog(provider = null) {
  $("#providerForm").reset();
  state.modelCatalogs = { openai: [], anthropic: [] };
  $("#providerId").value = provider?.id || "";
  $("#providerName").value = provider?.name || "";
  $("#providerDialogTitle").textContent = provider ? "编辑供应商" : "添加供应商";
  $("#providerError").textContent = "";
  $("#modelRows").innerHTML = "";
  for (const protocol of ["openai", "anthropic"]) {
    const endpoint = provider?.endpoints.find((item) => item.protocol === protocol);
    $(`[data-fetch-models="${protocol}"]`).textContent = "拉取模型";
    $(`#${protocol}Enabled`).checked = Boolean(endpoint) || (!provider && protocol === "openai");
    $(`#${protocol}BaseUrl`).value = endpoint?.baseUrl || "";
    $(`#${protocol}ApiKey`).value = "";
    $(`#${protocol}KeyHint`).textContent = endpoint ? `当前 ${endpoint.apiKeyHint}` : "";
    if (protocol === "anthropic") $("#anthropicVersion").value = endpoint?.anthropicVersion || "2023-06-01";
    endpointToggle(protocol);
  }
  (provider?.models || [{}]).forEach(addModelRow);
  dialogs.provider.showModal();
}

function providerFormPayload() {
  const providerId = $("#providerId").value;
  const endpoints = [];
  for (const protocol of ["openai", "anthropic"]) {
    if (!$(`#${protocol}Enabled`).checked) continue;
    const endpoint = {
      protocol,
      baseUrl: $(`#${protocol}BaseUrl`).value.trim(),
      apiKey: $(`#${protocol}ApiKey`).value.trim(),
      enabled: true,
    };
    if (protocol === "anthropic") endpoint.anthropicVersion = $("#anthropicVersion").value.trim();
    if (!endpoint.apiKey && providerId) delete endpoint.apiKey;
    endpoints.push(endpoint);
  }
  const models = $$(".model-row").map((row) => ({
    alias: $(".model-alias", row).value.trim(),
    upstream: $(".model-upstream", row).value.trim(),
    nativeProtocol: $(".model-protocol", row).value,
    enabled: true,
  }));
  return { name: $("#providerName").value.trim(), enabled: true, endpoints, models };
}

async function saveProvider(event) {
  event.preventDefault();
  const id = $("#providerId").value;
  const button = $("#saveProviderButton");
  button.disabled = true;
  $("#providerError").textContent = "";
  try {
    await api(id ? `/admin/api/providers/${id}` : "/admin/api/providers", {
      method: id ? "PUT" : "POST",
      body: JSON.stringify(providerFormPayload()),
    });
    dialogs.provider.close();
    toast(id ? "供应商设置已更新" : "供应商已添加");
    await refreshAll();
  } catch (error) {
    $("#providerError").textContent = error.message;
  } finally { button.disabled = false; }
}

async function testProvider(providerId, protocol, button) {
  const original = button.textContent;
  button.textContent = "测试中…";
  button.disabled = true;
  try {
    const result = await api(`/admin/api/providers/${providerId}/test`, {
      method: "POST", body: JSON.stringify({ protocol }),
    });
    const caps = result.capabilities
      ? ` · ${capabilitySummary(result.capabilities.chatCompletions, result.capabilities.responses).text}`
      : "";
    toast(`${protocol} 连接正常 · ${result.latencyMs}ms${result.models.length ? ` · 发现 ${result.models.length} 个模型` : ""}${caps}`);
    if (result.capabilities) await refreshAll();
  } catch (error) { toast(error.message, "error"); }
  finally { button.textContent = original; button.disabled = false; }
}

async function fetchProviderModels(protocol, button) {
  const original = button.textContent;
  button.textContent = "拉取中…";
  button.disabled = true;
  $("#providerError").textContent = "";
  try {
    const payload = {
      providerId: $("#providerId").value || undefined,
      protocol,
      baseUrl: $(`#${protocol}BaseUrl`).value.trim(),
      apiKey: $(`#${protocol}ApiKey`).value.trim() || undefined,
    };
    if (protocol === "anthropic") {
      payload.anthropicVersion = $("#anthropicVersion").value.trim();
      if ($("#openaiEnabled").checked && $("#openaiBaseUrl").value.trim()) {
        payload.fallbackEndpoint = {
          protocol: "openai",
          baseUrl: $("#openaiBaseUrl").value.trim(),
          apiKey: $("#openaiApiKey").value.trim() || undefined,
        };
      }
    }
    const result = await api("/admin/api/provider-models", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.modelCatalogs[protocol] = result.models || [];
    updateModelCatalogs();
    button.textContent = `已获取 ${state.modelCatalogs[protocol].length} 个`;
    toast(state.modelCatalogs[protocol].length
      ? (result.fallbackUsed
        ? "Anthropic 端点未提供模型列表，已从同一供应商的 OpenAI 端点获取"
        : `${protocol} 模型列表已更新`)
      : `${protocol} 连接成功，但供应商未返回模型列表`);
  } catch (error) {
    $("#providerError").textContent = error.message;
    button.textContent = original;
  } finally {
    button.disabled = false;
  }
}

async function createKey(event) {
  event.preventDefault();
  $("#keyError").textContent = "";
  try {
    const allowAllModels = scopeValue("keyScope") === "all";
    const result = await api("/admin/api/gateway-keys", {
      method: "POST",
      body: JSON.stringify({
        name: $("#keyName").value.trim(),
        expiresAt: $("#keyExpiry").value || null,
        allowAllModels,
        modelIds: allowAllModels ? [] : selectedModelIds("keyModelPermissions"),
      }),
    });
    dialogs.key.close();
    state.createdKey = result;
    rememberChatKey(result);
    $("#createdSecret").textContent = result.secret;
    dialogs.secret.showModal();
    $("#keyForm").reset();
    await refreshAll();
  } catch (error) { $("#keyError").textContent = error.message; }
}

async function updateKeyScope(event) {
  event.preventDefault();
  $("#keyScopeError").textContent = "";
  const allowAllModels = scopeValue("editKeyScope") === "all";
  try {
    await api(`/admin/api/gateway-keys/${$("#scopeKeyId").value}`, {
      method: "PUT",
      body: JSON.stringify({
        allowAllModels,
        modelIds: allowAllModels ? [] : selectedModelIds("editKeyModelPermissions"),
      }),
    });
    dialogs.keyScope.close();
    toast("模型权限已更新");
    await refreshAll();
  } catch (error) { $("#keyScopeError").textContent = error.message; }
}

function rememberChatKey(key) {
  let profiles = [];
  try { profiles = JSON.parse(sessionStorage.getItem("gateway-chat-key-profiles") || "[]"); } catch { /* reset invalid local data */ }
  profiles = profiles.filter((profile) => profile && profile.id !== key.id);
  profiles.unshift({ id: key.id, name: key.name, secret: key.secret });
  sessionStorage.setItem("gateway-chat-key-profiles", JSON.stringify(profiles.slice(0, 20)));
  sessionStorage.setItem("gateway-chat-active-key-id", key.id);
  sessionStorage.setItem("gateway-chat-key", key.secret);
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const input = document.createElement("textarea");
    input.value = value;
    input.style.position = "fixed";
    input.style.opacity = "0";
    document.body.append(input);
    input.select();
    document.execCommand("copy");
    input.remove();
  }
}

async function copyGatewayKey(keyId, button) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "读取中…";
  try {
    const result = await api(`/admin/api/gateway-keys/${keyId}/reveal`, { method: "POST" });
    await copyText(result.secret);
    rememberChatKey(result);
    button.textContent = "已复制";
    toast(`${result.name} 已复制，并已加入当前标签页的测试 Key`);
  } catch (error) {
    button.textContent = original;
    toast(error.message, "error");
  } finally {
    setTimeout(() => { button.textContent = original; button.disabled = false; }, 1200);
  }
}

document.addEventListener("click", async (event) => {
  const target = event.target.closest("button");
  if (!target) return;
  if (target.dataset.closeDialog) document.getElementById(target.dataset.closeDialog).close();
  if (target.dataset.view) {
    $$(".tab").forEach((tab) => tab.classList.toggle("active", tab === target));
    $$(".view").forEach((view) => view.classList.toggle("active", view.id === `${target.dataset.view}View`));
  }
  if (target.dataset.editProvider) openProviderDialog(state.providers.find((provider) => provider.id === target.dataset.editProvider));
  if (target.dataset.copyGatewayKey) await copyGatewayKey(target.dataset.copyGatewayKey, target);
  if (target.dataset.editKeyScope) openKeyScopeDialog(state.keys.find((key) => key.id === target.dataset.editKeyScope));
  if (target.dataset.testProvider) await testProvider(target.dataset.testProvider, target.dataset.protocol, target);
  if (target.dataset.fetchModels) await fetchProviderModels(target.dataset.fetchModels, target);
  if (target.dataset.disableProvider && confirm("停用后该供应商的模型将立即无法调用。继续吗？")) {
    try { await api(`/admin/api/providers/${target.dataset.disableProvider}`, { method: "DELETE" }); await refreshAll(); toast("供应商已停用"); }
    catch (error) { toast(error.message, "error"); }
  }
  if (target.dataset.revokeKey && confirm("撤销后使用这枚 Key 的客户端会立即认证失败。继续吗？")) {
    try { await api(`/admin/api/gateway-keys/${target.dataset.revokeKey}`, { method: "DELETE" }); await refreshAll(); toast("调用 Key 已撤销"); }
    catch (error) { toast(error.message, "error"); }
  }
  if (target.classList.contains("remove-model")) target.closest(".model-row").remove();
});

$("#loginForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  state.token = $("#adminTokenInput").value.trim();
  sessionStorage.setItem("gateway-admin-token", state.token);
  $("#loginError").textContent = "";
  await authenticate();
});
$("#logoutButton").addEventListener("click", () => {
  state.token = "";
  sessionStorage.removeItem("gateway-admin-token");
  location.reload();
});
$("#addProviderButton").addEventListener("click", () => openProviderDialog());
$("#addModelButton").addEventListener("click", () => addModelRow());
$("#providerForm").addEventListener("submit", saveProvider);
$("#addKeyButton").addEventListener("click", openKeyDialog);
$("#keyForm").addEventListener("submit", createKey);
$("#keyScopeForm").addEventListener("submit", updateKeyScope);
$("#copySecretButton").addEventListener("click", async () => {
  await copyText($("#createdSecret").textContent);
  toast("已复制到剪贴板");
});
$("#testCreatedKeyButton").addEventListener("click", () => {
  if (state.createdKey) rememberChatKey(state.createdKey);
  location.href = "/chat/";
});
for (const input of $$('input[name="keyScope"]')) {
  input.addEventListener("change", () => updateScopePicker("keyScope", "keyModelPermissions"));
}
for (const input of $$('input[name="editKeyScope"]')) {
  input.addEventListener("change", () => updateScopePicker("editKeyScope", "editKeyModelPermissions"));
}
for (const protocol of ["openai", "anthropic"]) {
  $(`#${protocol}Enabled`).addEventListener("change", () => endpointToggle(protocol));
}
$("#modelRows").addEventListener("change", (event) => {
  if (event.target.classList.contains("model-protocol")) updateModelCatalogs();
});

authenticate();
