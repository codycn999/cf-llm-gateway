function loadKeyProfiles() {
  try {
    const profiles = JSON.parse(sessionStorage.getItem("gateway-chat-key-profiles") || "[]");
    return Array.isArray(profiles)
      ? profiles.filter((profile) => profile && typeof profile.id === "string" && typeof profile.secret === "string")
      : [];
  } catch {
    return [];
  }
}

const initialProfiles = loadKeyProfiles();
const initialProfileId = sessionStorage.getItem("gateway-chat-active-key-id") || "";
const initialProfile = initialProfiles.find((profile) => profile.id === initialProfileId);

const state = {
  key: initialProfile?.secret || sessionStorage.getItem("gateway-chat-key") || "",
  keyProfiles: initialProfiles,
  activeProfileId: initialProfile?.id || "",
  adminToken: sessionStorage.getItem("gateway-admin-token") || "",
  models: [],
  messages: [],
  connected: false,
  generating: false,
  controller: null,
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function toast(message, type = "success") {
  const element = document.createElement("div");
  element.className = `toast ${type}`;
  element.textContent = message;
  $("#toastRegion").append(element);
  setTimeout(() => element.remove(), 3800);
}

function setConnectionStatus(label, online = false) {
  $("#connectionLabel").textContent = label;
  $("#connectionStatus").classList.toggle("online", online);
}

function errorMessage(payload, fallback) {
  return payload?.error?.message || payload?.message || fallback;
}

async function readError(response) {
  const text = await response.text();
  try {
    return errorMessage(JSON.parse(text), `请求失败 (${response.status})`);
  } catch {
    return text.slice(0, 400) || `请求失败 (${response.status})`;
  }
}

function gatewayHeaders() {
  return {
    authorization: `Bearer ${state.key}`,
    "content-type": "application/json",
  };
}

function saveKeyProfiles() {
  sessionStorage.setItem("gateway-chat-key-profiles", JSON.stringify(state.keyProfiles.slice(0, 20)));
  if (state.activeProfileId) sessionStorage.setItem("gateway-chat-active-key-id", state.activeProfileId);
  else sessionStorage.removeItem("gateway-chat-active-key-id");
}

function adminHeaders() {
  const headers = new Headers();
  if (state.adminToken) headers.set("authorization", `Bearer ${state.adminToken}`);
  return headers;
}

async function loadAdminKeyProfiles() {
  try {
    const response = await fetch("/admin/api/gateway-keys", { headers: adminHeaders() });
    if (!response.ok) return;
    const payload = await response.json();
    const adminKeys = Array.isArray(payload.keys) ? payload.keys : [];
    const existingProfiles = new Map(state.keyProfiles.map((profile) => [profile.id, profile]));
    const adminProfiles = adminKeys
      .filter((key) => key?.enabled && key?.recoverable)
      .map((key) => ({
        id: key.id,
        name: key.name,
        secret: existingProfiles.get(key.id)?.secret || "",
        hint: key.hint,
        managed: true,
      }));
    const knownAdminIds = new Set(adminKeys.map((key) => key?.id).filter(Boolean));
    state.keyProfiles = [
      ...adminProfiles,
      ...state.keyProfiles.filter((profile) => !knownAdminIds.has(profile.id)),
    ];
    renderKeyProfiles();
  } catch {
    // Non-admin users can continue to enter a gateway key manually.
  }
}

async function revealAdminKey(profile) {
  const response = await fetch(`/admin/api/gateway-keys/${encodeURIComponent(profile.id)}/reveal`, {
    method: "POST",
    headers: adminHeaders(),
  });
  if (!response.ok) throw new Error(await readError(response));
  const payload = await response.json();
  profile.name = payload.name || profile.name;
  profile.secret = payload.secret;
  return profile.secret;
}

function renderKeyProfiles() {
  const select = $("#keyProfileSelect");
  select.replaceChildren(...state.keyProfiles.map((profile) => {
    const option = document.createElement("option");
    option.value = profile.id;
    const suffix = profile.secret?.slice(-4) || profile.hint?.slice(-4) || "----";
    option.textContent = `${profile.name || "未命名"} · …${suffix}`;
    return option;
  }));
  const manual = document.createElement("option");
  manual.value = "__manual__";
  manual.textContent = "手动输入其他 Key";
  select.append(manual);
  select.value = state.keyProfiles.some((profile) => profile.id === state.activeProfileId)
    ? state.activeProfileId
    : "__manual__";
}

function rememberConnectedKey(secret, keyName) {
  let profile = state.keyProfiles.find((candidate) => candidate.secret === secret);
  if (!profile) {
    profile = {
      id: `local-${crypto.randomUUID()}`,
      name: keyName || "未命名",
      secret,
    };
    state.keyProfiles.unshift(profile);
  } else if (keyName) {
    profile.name = keyName;
  }
  state.activeProfileId = profile.id;
  saveKeyProfiles();
  renderKeyProfiles();
}

function resetConnectionUi() {
  state.models = [];
  $("#modelSelect").innerHTML = '<option value="">请先连接网关</option>';
  $("#modelBadge").textContent = "未连接";
  $("#modelBadge").classList.remove("live");
  $("#connectionError").textContent = "";
  $("#connectButton").textContent = "连接并加载模型";
  setConnectionStatus("尚未连接");
  setConnected(false);
}

function setConnected(connected) {
  state.connected = connected;
  $("#modelSettings").disabled = !connected || state.generating;
  $("#messageInput").disabled = !connected || state.generating;
  $("#clearButton").disabled = !state.messages.length || state.generating;
  $("#forgetKeyButton").hidden = !connected;
  $$("[data-prompt]").forEach((button) => { button.disabled = !connected || state.generating; });
  updateComposer();
}

function updateComposer() {
  const input = $("#messageInput");
  const model = $("#modelSelect").value;
  const canSend = state.connected && Boolean(model) && Boolean(input.value.trim());
  const button = $("#sendButton");
  button.disabled = state.generating ? false : !canSend;
  button.classList.toggle("generating", state.generating);
  $("#sendButtonLabel").textContent = state.generating ? "停止" : "发送";
  $("#composerHint").textContent = state.generating
    ? "正在接收流式响应"
    : state.connected
      ? `${model || "请选择模型"} · Enter 发送`
      : "等待网关连接";
}

async function connect(event) {
  event?.preventDefault();
  const key = $("#gatewayKey").value.trim();
  if (!key) return;

  state.key = key;
  const button = $("#connectButton");
  button.disabled = true;
  button.textContent = "正在连接…";
  $("#connectionError").textContent = "";
  setConnectionStatus("正在连接");

  try {
    const response = await fetch("/v1/models", { headers: gatewayHeaders() });
    if (!response.ok) throw new Error(await readError(response));
    const payload = await response.json();
    state.models = Array.isArray(payload.data) ? payload.data.map((item) => item.id).filter(Boolean) : [];
    if (!state.models.length) throw new Error("网关当前没有可用的模型路由。");

    const previousModel = sessionStorage.getItem("gateway-chat-model") || "";
    const select = $("#modelSelect");
    select.replaceChildren(...state.models.map((model) => {
      const option = document.createElement("option");
      option.value = model;
      option.textContent = model;
      return option;
    }));
    select.value = state.models.includes(previousModel) ? previousModel : state.models[0];
    rememberConnectedKey(state.key, payload.gateway_key?.name);
    sessionStorage.setItem("gateway-chat-key", state.key);
    sessionStorage.setItem("gateway-chat-model", select.value);
    $("#modelBadge").textContent = `${state.models.length} 个模型`;
    $("#modelBadge").classList.add("live");
    setConnectionStatus("网关已连接", true);
    setConnected(true);
    $("#messageInput").placeholder = "输入消息，测试模型响应…";
    $("#messageInput").focus();
    toast(`已加载 ${state.models.length} 个模型`);
  } catch (error) {
    setConnected(false);
    setConnectionStatus("连接失败");
    $("#modelBadge").textContent = "未连接";
    $("#modelBadge").classList.remove("live");
    $("#connectionError").textContent = error instanceof Error ? error.message : String(error);
  } finally {
    button.disabled = false;
    button.textContent = state.connected ? "重新加载模型" : "连接并加载模型";
  }
}

function forgetKey() {
  state.controller?.abort();
  if (state.activeProfileId) {
    state.keyProfiles = state.keyProfiles.filter((profile) => profile.id !== state.activeProfileId);
  } else {
    state.keyProfiles = state.keyProfiles.filter((profile) => profile.secret !== state.key);
  }
  const nextProfile = state.keyProfiles[0];
  state.activeProfileId = nextProfile?.id || "";
  state.key = nextProfile?.secret || "";
  saveKeyProfiles();
  renderKeyProfiles();
  sessionStorage.removeItem("gateway-chat-key");
  sessionStorage.removeItem("gateway-chat-model");
  $("#gatewayKey").value = state.key;
  resetConnectionUi();
  $("#gatewayKey").focus();
}

async function selectKeyProfile() {
  state.controller?.abort();
  const select = $("#keyProfileSelect");
  const profileId = select.value;
  const profile = state.keyProfiles.find((candidate) => candidate.id === profileId);
  resetConnectionUi();
  state.activeProfileId = profile?.id || "";
  select.disabled = true;
  try {
    state.key = profile?.secret || (profile?.managed ? await revealAdminKey(profile) : "");
    $("#gatewayKey").value = state.key;
    saveKeyProfiles();
    if (profile) await connect();
    else $("#gatewayKey").focus();
  } catch (error) {
    state.activeProfileId = "";
    state.key = "";
    $("#gatewayKey").value = "";
    saveKeyProfiles();
    $("#connectionError").textContent = error instanceof Error ? error.message : String(error);
  } finally {
    select.disabled = false;
  }
}

function timeLabel() {
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(new Date());
}

function messageElement(message) {
  const article = document.createElement("article");
  article.className = `message ${message.role}${message.failed ? " error" : ""}`;
  article.dataset.messageId = message.id;

  const avatar = document.createElement("span");
  avatar.className = "message-avatar";
  avatar.textContent = message.role === "assistant" ? "G" : "你";

  const main = document.createElement("div");
  main.className = "message-main";
  const meta = document.createElement("div");
  meta.className = "message-meta";
  const author = document.createElement("strong");
  author.textContent = message.role === "assistant" ? message.model : "你";
  const action = document.createElement(message.role === "assistant" ? "button" : "span");
  if (message.role === "assistant") {
    action.type = "button";
    action.className = "copy-message";
    action.textContent = "复制";
    action.hidden = !message.content || message.streaming;
    action.addEventListener("click", async () => {
      await navigator.clipboard.writeText(message.content);
      action.textContent = "已复制";
      setTimeout(() => { action.textContent = "复制"; }, 1200);
    });
  } else {
    action.textContent = message.time;
  }
  const copy = document.createElement("div");
  copy.className = `message-copy${message.streaming ? " typing-cursor" : ""}`;
  copy.textContent = message.content;
  meta.append(author, action);
  main.append(meta, copy);
  article.append(avatar, main);
  return article;
}

function appendMessage(message) {
  $("#emptyChat").hidden = true;
  const element = messageElement(message);
  $("#messages").append(element);
  scrollMessages();
  $("#clearButton").disabled = state.generating;
  return element;
}

function updateAssistant(element, message) {
  const copy = $(".message-copy", element);
  copy.textContent = message.content;
  copy.classList.toggle("typing-cursor", message.streaming);
  element.classList.toggle("error", Boolean(message.failed));
  const action = $(".copy-message", element);
  if (action) action.hidden = !message.content || message.streaming;
  scrollMessages();
}

function scrollMessages() {
  const messages = $("#messages");
  messages.scrollTop = messages.scrollHeight;
}

function clearConversation() {
  if (state.generating) return;
  state.messages = [];
  $$(".message", $("#messages")).forEach((message) => message.remove());
  $("#emptyChat").hidden = false;
  $("#conversationTitle").textContent = "新对话";
  $("#requestMeta").textContent = state.connected ? "准备就绪" : "等待连接";
  $("#clearButton").disabled = true;
  $("#messageInput").focus();
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    return part?.text || part?.content || "";
  }).join("");
}

function chunkText(payload) {
  const delta = payload?.choices?.[0]?.delta;
  return textFromContent(delta?.content);
}

async function consumeStream(response, onText) {
  if (!response.body) throw new Error("上游未返回响应内容。");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let usage = null;

  const processBlock = (block) => {
    const data = block.split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data || data === "[DONE]") return;
    let payload;
    try { payload = JSON.parse(data); } catch { return; }
    if (payload.error) throw new Error(errorMessage(payload, "模型返回了流式错误。"));
    const text = chunkText(payload);
    if (text) onText(text);
    if (payload.usage) usage = payload.usage;
  };

  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done }).replace(/\r\n/g, "\n");
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() || "";
    for (const block of blocks) processBlock(block);
    if (done) break;
  }
  if (buffer.trim()) processBlock(buffer);
  return usage;
}

async function consumeResponse(response, onText) {
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("text/event-stream")) return consumeStream(response, onText);
  const payload = await response.json();
  if (payload.error) throw new Error(errorMessage(payload, "模型返回了错误。"));
  const text = textFromContent(payload?.choices?.[0]?.message?.content);
  if (text) onText(text);
  return payload.usage || null;
}

function tokenSummary(usage) {
  const total = usage?.total_tokens ?? usage?.totalTokens;
  return Number.isFinite(total) ? ` · ${total} tokens` : "";
}

async function sendMessage(event) {
  event.preventDefault();
  if (state.generating) {
    state.controller?.abort();
    return;
  }

  const input = $("#messageInput");
  const content = input.value.trim();
  const model = $("#modelSelect").value;
  if (!state.connected || !content || !model) return;

  const userMessage = {
    id: crypto.randomUUID(), role: "user", content, time: timeLabel(), model,
  };
  state.messages.push(userMessage);
  appendMessage(userMessage);
  if (state.messages.filter((message) => message.role === "user").length === 1) {
    $("#conversationTitle").textContent = content.length > 32 ? `${content.slice(0, 32)}…` : content;
  }
  input.value = "";
  resizeComposer();

  const assistantMessage = {
    id: crypto.randomUUID(), role: "assistant", content: "", time: timeLabel(), model, streaming: true,
  };
  state.messages.push(assistantMessage);
  const assistantElement = appendMessage(assistantMessage);
  const systemPrompt = $("#systemPrompt").value.trim();
  const requestMessages = [
    ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
    ...state.messages
      .filter((message) => message.id !== assistantMessage.id && !message.failed)
      .map(({ role, content: messageContent }) => ({ role, content: messageContent })),
  ];

  state.generating = true;
  state.controller = new AbortController();
  $("#modelSettings").disabled = true;
  input.disabled = true;
  $("#clearButton").disabled = true;
  $$("[data-prompt]").forEach((button) => { button.disabled = true; });
  updateComposer();
  const startedAt = performance.now();
  $("#requestMeta").textContent = `${model} · 请求中`;

  try {
    const requestBody = {
      model,
      messages: requestMessages,
      max_completion_tokens: Number($("#maxTokens").value),
      stream: true,
    };
    if ($("#temperatureEnabled").checked) {
      requestBody.temperature = Number($("#temperature").value);
    }
    const response = await fetch("/v1/chat/completions", {
      method: "POST",
      headers: gatewayHeaders(),
      signal: state.controller.signal,
      body: JSON.stringify(requestBody),
    });
    if (!response.ok) throw new Error(await readError(response));
    const usage = await consumeResponse(response, (text) => {
      assistantMessage.content += text;
      updateAssistant(assistantElement, assistantMessage);
    });
    if (!assistantMessage.content) assistantMessage.content = "模型已结束响应，但没有返回文本内容。";
    const elapsed = Math.round(performance.now() - startedAt);
    $("#requestMeta").textContent = `${model} · ${elapsed} ms${tokenSummary(usage)}`;
  } catch (error) {
    const aborted = error instanceof DOMException && error.name === "AbortError";
    if (aborted) {
      if (!assistantMessage.content) {
        state.messages = state.messages.filter((message) => message.id !== assistantMessage.id);
        assistantElement.remove();
      }
      $("#requestMeta").textContent = `${model} · 已停止`;
    } else {
      assistantMessage.failed = true;
      assistantMessage.content = `请求失败：${error instanceof Error ? error.message : String(error)}`;
      $("#requestMeta").textContent = `${model} · 请求失败`;
      toast(assistantMessage.content, "error");
    }
  } finally {
    assistantMessage.streaming = false;
    updateAssistant(assistantElement, assistantMessage);
    state.generating = false;
    state.controller = null;
    $("#modelSettings").disabled = false;
    input.disabled = false;
    $("#clearButton").disabled = !state.messages.length;
    $$("[data-prompt]").forEach((button) => { button.disabled = false; });
    updateComposer();
    input.focus();
  }
}

function resizeComposer() {
  const input = $("#messageInput");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
}

$("#connectionForm").addEventListener("submit", connect);
$("#keyProfileSelect").addEventListener("change", selectKeyProfile);
$("#composerForm").addEventListener("submit", sendMessage);
$("#forgetKeyButton").addEventListener("click", forgetKey);
$("#clearButton").addEventListener("click", clearConversation);
$("#toggleKeyButton").addEventListener("click", () => {
  const input = $("#gatewayKey");
  const showing = input.type === "text";
  input.type = showing ? "password" : "text";
  $("#toggleKeyButton").textContent = showing ? "显示" : "隐藏";
  $("#toggleKeyButton").setAttribute("aria-label", showing ? "显示调用 Key" : "隐藏调用 Key");
});
$("#temperature").addEventListener("input", () => {
  if ($("#temperatureEnabled").checked) {
    $("#temperatureValue").textContent = Number($("#temperature").value).toFixed(1);
  }
});
$("#temperatureEnabled").addEventListener("change", () => {
  const enabled = $("#temperatureEnabled").checked;
  $("#temperature").disabled = !enabled;
  $("#temperatureValue").textContent = enabled
    ? Number($("#temperature").value).toFixed(1)
    : "默认";
});
$("#modelSelect").addEventListener("change", () => {
  sessionStorage.setItem("gateway-chat-model", $("#modelSelect").value);
  updateComposer();
});
$("#messageInput").addEventListener("input", () => {
  resizeComposer();
  updateComposer();
});
$("#messageInput").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("#composerForm").requestSubmit();
  }
});
$$("[data-prompt]").forEach((button) => {
  button.disabled = true;
  button.addEventListener("click", () => {
    $("#messageInput").value = button.dataset.prompt;
    resizeComposer();
    updateComposer();
    $("#messageInput").focus();
  });
});

async function initialize() {
  renderKeyProfiles();
  $("#gatewayKey").value = state.key;
  setConnected(false);
  await loadAdminKeyProfiles();
  if (state.key) await connect();
}

initialize();
