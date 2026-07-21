const state = {
  token: sessionStorage.getItem("gateway-admin-token") || "",
  providers: [],
  keys: [],
  audit: [],
  modelCatalogs: { openai: [], anthropic: [] },
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const dialogs = {
  login: $("#loginDialog"),
  provider: $("#providerDialog"),
  key: $("#keyDialog"),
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
            <span class="protocol">${escapeHtml(endpoint.protocol)}</span>
            <span class="endpoint-url" title="${escapeHtml(endpoint.baseUrl)}">${escapeHtml(endpoint.baseUrl)} · ${escapeHtml(endpoint.apiKeyHint)}</span>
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
      <td><span class="badge ${key.enabled ? "live" : ""}">${key.enabled ? "有效" : "已撤销"}</span></td>
      <td class="muted">${formatDate(key.lastUsedAt)}</td>
      <td class="muted">${formatDate(key.createdAt)}</td>
      <td>${key.enabled ? `<button class="danger-link" data-revoke-key="${key.id}" type="button">撤销</button>` : ""}</td>
    </tr>
  `).join("") : `<tr><td colspan="6" class="muted">尚未创建调用 Key。</td></tr>`;
}

function renderAudit() {
  const labels = {
    "provider.created": "创建供应商",
    "provider.updated": "更新供应商",
    "provider.disabled": "停用供应商",
    "gateway_key.created": "创建调用 Key",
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
    toast(`${protocol} 连接正常 · ${result.latencyMs}ms${result.models.length ? ` · 发现 ${result.models.length} 个模型` : ""}`);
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
    if (protocol === "anthropic") payload.anthropicVersion = $("#anthropicVersion").value.trim();
    const result = await api("/admin/api/provider-models", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    state.modelCatalogs[protocol] = result.models || [];
    updateModelCatalogs();
    button.textContent = `已获取 ${state.modelCatalogs[protocol].length} 个`;
    toast(state.modelCatalogs[protocol].length
      ? `${protocol} 模型列表已更新`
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
    const result = await api("/admin/api/gateway-keys", {
      method: "POST",
      body: JSON.stringify({ name: $("#keyName").value.trim(), expiresAt: $("#keyExpiry").value || null }),
    });
    dialogs.key.close();
    $("#createdSecret").textContent = result.secret;
    dialogs.secret.showModal();
    $("#keyForm").reset();
    await refreshAll();
  } catch (error) { $("#keyError").textContent = error.message; }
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
$("#addKeyButton").addEventListener("click", () => { $("#keyError").textContent = ""; dialogs.key.showModal(); });
$("#keyForm").addEventListener("submit", createKey);
$("#copySecretButton").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("#createdSecret").textContent);
  toast("已复制到剪贴板");
});
for (const protocol of ["openai", "anthropic"]) {
  $(`#${protocol}Enabled`).addEventListener("change", () => endpointToggle(protocol));
}
$("#modelRows").addEventListener("change", (event) => {
  if (event.target.classList.contains("model-protocol")) updateModelCatalogs();
});

authenticate();
