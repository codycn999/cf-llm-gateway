import { GatewayError, type JsonObject } from "./types";

function record(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const item = record(part);
      if (typeof item.text === "string") return item.text;
      if (typeof item.content === "string") return item.content;
      return "";
    })
    .join("");
}

function openAIContentToAnthropic(content: unknown): unknown {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return content.map((part) => {
    const item = record(part);
    if (item.type === "text" || item.type === "input_text" || item.type === "output_text") {
      return { type: "text", text: String(item.text ?? "") };
    }
    if (item.type === "image_url" || item.type === "input_image") {
      const image = record(item.image_url);
      const url = typeof item.image_url === "string" ? item.image_url : String(image.url ?? item.image_url ?? "");
      if (!url) throw new GatewayError(400, "unsupported_feature", "An image block has no URL.");
      if (url.startsWith("data:")) {
        const match = /^data:([^;,]+);base64,(.+)$/s.exec(url);
        if (!match) throw new GatewayError(400, "unsupported_feature", "Only base64 data URLs are supported.");
        return { type: "image", source: { type: "base64", media_type: match[1], data: match[2] } };
      }
      return { type: "image", source: { type: "url", url } };
    }
    throw new GatewayError(400, "unsupported_feature", `Unsupported OpenAI content block: ${String(item.type)}`);
  });
}

function anthropicContentToOpenAI(content: unknown): unknown {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => record(part).type !== "tool_use" && record(part).type !== "tool_result")
    .map((part) => {
      const item = record(part);
      if (item.type === "text") return { type: "text", text: String(item.text ?? "") };
      if (item.type === "image") {
        const source = record(item.source);
        if (source.type === "url") return { type: "image_url", image_url: { url: String(source.url ?? "") } };
        if (source.type === "base64") {
          return {
            type: "image_url",
            image_url: { url: `data:${String(source.media_type ?? "application/octet-stream")};base64,${String(source.data ?? "")}` },
          };
        }
      }
      throw new GatewayError(400, "unsupported_feature", `Unsupported Anthropic content block: ${String(item.type)}`);
    });
}

function openAIToolsToAnthropic(tools: unknown): unknown[] | undefined {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) throw new GatewayError(400, "invalid_request", "tools must be an array.");
  return tools.map((tool) => {
    const item = record(tool);
    if (item.type !== "function") {
      throw new GatewayError(400, "unsupported_feature", `Only function tools can be converted; got ${String(item.type)}.`);
    }
    const nestedFunction = record(item.function);
    const fn = Object.keys(nestedFunction).length ? nestedFunction : item;
    return {
      name: String(fn.name ?? ""),
      description: typeof fn.description === "string" ? fn.description : undefined,
      input_schema: record(fn.parameters ?? fn.input_schema),
    };
  });
}

function anthropicToolsToOpenAI(tools: unknown): unknown[] | undefined {
  if (tools === undefined) return undefined;
  if (!Array.isArray(tools)) throw new GatewayError(400, "invalid_request", "tools must be an array.");
  return tools.map((tool) => {
    const item = record(tool);
    return {
      type: "function",
      function: {
        name: String(item.name ?? ""),
        description: typeof item.description === "string" ? item.description : undefined,
        parameters: record(item.input_schema),
      },
    };
  });
}

function openAIToolChoiceToAnthropic(choice: unknown): unknown {
  if (choice === undefined) return undefined;
  if (choice === "auto") return { type: "auto" };
  if (choice === "required") return { type: "any" };
  if (choice === "none") return { type: "none" };
  const item = record(choice);
  const fn = record(item.function);
  if (item.type === "function" && typeof fn.name === "string") return { type: "tool", name: fn.name };
  if (item.type === "function" && typeof item.name === "string") return { type: "tool", name: item.name };
  throw new GatewayError(400, "unsupported_feature", "Unsupported OpenAI tool_choice value.");
}

function anthropicToolChoiceToOpenAI(choice: unknown): unknown {
  if (choice === undefined) return undefined;
  const item = record(choice);
  if (item.type === "auto") return "auto";
  if (item.type === "any") return "required";
  if (item.type === "none") return "none";
  if (item.type === "tool" && typeof item.name === "string") {
    return { type: "function", function: { name: item.name } };
  }
  throw new GatewayError(400, "unsupported_feature", "Unsupported Anthropic tool_choice value.");
}

/**
 * Fields that exist in one protocol but have no faithful equivalent in the
 * other. Cross-protocol conversion is intentionally lossy: these are dropped on
 * a best-effort basis instead of rejected, and reported to the caller through
 * the `x-gateway-dropped-fields` response header. Same-protocol calls never
 * reach the converters — they are forwarded natively and stay lossless.
 */
export const OPENAI_ONLY_FIELDS = [
  "audio", "logit_bias", "logprobs", "top_logprobs", "modalities", "n",
  "prediction", "seed", "service_tier", "store", "stream_options",
  "frequency_penalty", "presence_penalty", "parallel_tool_calls", "user",
  "web_search_options",
];

export const ANTHROPIC_ONLY_FIELDS = [
  "thinking", "output_config", "mcp_servers", "context_management",
  "top_k", "metadata", "service_tier", "container",
];

export const OPENAI_RESPONSES_ONLY_FIELDS = [
  "background", "conversation", "include", "previous_response_id",
  "prompt", "reasoning", "text", "truncation",
];

/** Returns the subset of `fields` present in `body`, for lossy-conversion reporting. */
export function droppedFields(body: JsonObject, fields: string[]): string[] {
  return fields.filter((field) => body[field] !== undefined);
}

/** Best-effort JSON-output steering when the target protocol lacks response_format. */
function responseFormatInstruction(format: unknown): string | undefined {
  const item = record(format);
  if (item.type === "json_object") {
    return "You must respond with a single valid JSON object and no other text.";
  }
  if (item.type === "json_schema") {
    const schema = record(item.json_schema);
    const shape = schema.schema ?? schema;
    return `You must respond with a single valid JSON value conforming to this JSON Schema, and no other text:\n${JSON.stringify(shape)}`;
  }
  return undefined;
}

export function openAIChatToAnthropic(body: JsonObject, upstreamModel: string): JsonObject {
  if (!Array.isArray(body.messages)) throw new GatewayError(400, "invalid_request", "messages must be an array.");

  const systemParts: string[] = [];
  const messages: JsonObject[] = [];
  for (const rawMessage of body.messages) {
    const message = record(rawMessage);
    const role = String(message.role ?? "");
    if (role === "system" || role === "developer") {
      systemParts.push(textFromContent(message.content));
      continue;
    }
    if (role === "tool") {
      messages.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: String(message.tool_call_id ?? ""), content: textFromContent(message.content) }],
      });
      continue;
    }
    if (role !== "user" && role !== "assistant") {
      throw new GatewayError(400, "unsupported_feature", `Unsupported OpenAI message role: ${role}`);
    }

    let content = openAIContentToAnthropic(message.content);
    if (role === "assistant" && Array.isArray(message.tool_calls)) {
      const blocks = Array.isArray(content) ? [...content] : content ? [{ type: "text", text: content }] : [];
      for (const rawCall of message.tool_calls) {
        const call = record(rawCall);
        const fn = record(call.function);
        let input: unknown = {};
        try {
          input = typeof fn.arguments === "string" && fn.arguments ? JSON.parse(fn.arguments) : {};
        } catch {
          throw new GatewayError(400, "invalid_request", `Tool arguments for ${String(fn.name)} are not valid JSON.`);
        }
        blocks.push({ type: "tool_use", id: String(call.id ?? ""), name: String(fn.name ?? ""), input });
      }
      content = blocks;
    }
    messages.push({ role, content });
  }

  const formatInstruction = responseFormatInstruction(body.response_format);
  if (formatInstruction) systemParts.push(formatInstruction);

  const stop = body.stop;
  return {
    model: upstreamModel,
    max_tokens: Number(body.max_completion_tokens ?? body.max_tokens ?? 4096),
    messages,
    ...(systemParts.length ? { system: systemParts.join("\n\n") } : {}),
    ...(body.stream !== undefined ? { stream: Boolean(body.stream) } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
    ...(stop !== undefined ? { stop_sequences: Array.isArray(stop) ? stop : [stop] } : {}),
    ...(body.tools !== undefined ? { tools: openAIToolsToAnthropic(body.tools) } : {}),
    ...(body.tool_choice !== undefined ? { tool_choice: openAIToolChoiceToAnthropic(body.tool_choice) } : {}),
  };
}

export function anthropicToOpenAIChat(body: JsonObject, upstreamModel: string): JsonObject {
  if (!Array.isArray(body.messages)) throw new GatewayError(400, "invalid_request", "messages must be an array.");

  const messages: JsonObject[] = [];
  if (body.system !== undefined) messages.push({ role: "system", content: textFromContent(body.system) });

  for (const rawMessage of body.messages) {
    const message = record(rawMessage);
    const role = String(message.role ?? "");
    if (role !== "user" && role !== "assistant") {
      throw new GatewayError(400, "unsupported_feature", `Unsupported Anthropic message role: ${role}`);
    }
    if (!Array.isArray(message.content)) {
      messages.push({ role, content: String(message.content ?? "") });
      continue;
    }

    if (role === "assistant") {
      const toolCalls = message.content
        .filter((part) => record(part).type === "tool_use")
        .map((part) => {
          const tool = record(part);
          return {
            id: String(tool.id ?? ""),
            type: "function",
            function: { name: String(tool.name ?? ""), arguments: JSON.stringify(tool.input ?? {}) },
          };
        });
      const converted = anthropicContentToOpenAI(message.content);
      messages.push({
        role: "assistant",
        content: Array.isArray(converted) && converted.length === 0 ? null : converted,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    const normalParts: unknown[] = [];
    const flushNormal = (): void => {
      if (normalParts.length) messages.push({ role: "user", content: anthropicContentToOpenAI(normalParts) });
      normalParts.length = 0;
    };
    for (const part of message.content) {
      const item = record(part);
      if (item.type !== "tool_result") {
        normalParts.push(part);
        continue;
      }
      flushNormal();
      messages.push({
        role: "tool",
        tool_call_id: String(item.tool_use_id ?? ""),
        content: textFromContent(item.content),
      });
    }
    flushNormal();
  }

  return {
    model: upstreamModel,
    messages,
    ...(body.max_tokens !== undefined ? { max_tokens: body.max_tokens } : {}),
    ...(body.stream !== undefined ? { stream: Boolean(body.stream) } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
    ...(body.stop_sequences !== undefined ? { stop: body.stop_sequences } : {}),
    ...(body.tools !== undefined ? { tools: anthropicToolsToOpenAI(body.tools) } : {}),
    ...(body.tool_choice !== undefined ? { tool_choice: anthropicToolChoiceToOpenAI(body.tool_choice) } : {}),
  };
}

function responsesInputToChatMessages(input: unknown): JsonObject[] {
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (!Array.isArray(input)) throw new GatewayError(400, "invalid_request", "Responses input must be a string or array.");
  const messages: JsonObject[] = [];
  for (const rawItem of input) {
    const item = record(rawItem);
    if (item.type === "function_call_output") {
      messages.push({ role: "tool", tool_call_id: String(item.call_id ?? ""), content: textFromContent(item.output) });
      continue;
    }
    if (item.type === "function_call") {
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [{
          id: String(item.call_id ?? item.id ?? ""),
          type: "function",
          function: { name: String(item.name ?? ""), arguments: String(item.arguments ?? "{}") },
        }],
      });
      continue;
    }
    const role = String(item.role ?? "user");
    messages.push({ role, content: item.content ?? "" });
  }
  return messages;
}

export function openAIResponsesToAnthropic(body: JsonObject, upstreamModel: string): JsonObject {
  const chatBody: JsonObject = {
    model: body.model,
    messages: responsesInputToChatMessages(body.input),
    max_completion_tokens: body.max_output_tokens,
    stream: body.stream,
    temperature: body.temperature,
    top_p: body.top_p,
    tools: body.tools,
    tool_choice: body.tool_choice,
  };
  if (body.instructions !== undefined) {
    (chatBody.messages as JsonObject[]).unshift({ role: "developer", content: body.instructions });
  }
  return openAIChatToAnthropic(chatBody, upstreamModel);
}

export function anthropicResponseToOpenAIChat(response: JsonObject, alias: string): JsonObject {
  const content = Array.isArray(response.content) ? response.content : [];
  const text = content.filter((part) => record(part).type === "text").map((part) => String(record(part).text ?? "")).join("");
  const reasoning = content
    .filter((part) => record(part).type === "thinking")
    .map((part) => String(record(part).thinking ?? ""))
    .join("");
  const toolCalls = content
    .filter((part) => record(part).type === "tool_use")
    .map((part) => {
      const tool = record(part);
      return {
        id: String(tool.id ?? ""),
        type: "function",
        function: { name: String(tool.name ?? ""), arguments: JSON.stringify(tool.input ?? {}) },
      };
    });
  const usage = record(response.usage);
  const promptTokens = Number(usage.input_tokens ?? 0);
  const completionTokens = Number(usage.output_tokens ?? 0);
  return {
    id: String(response.id ?? `chatcmpl_${crypto.randomUUID()}`),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: alias,
    choices: [{
      index: 0,
      message: {
        role: "assistant",
        content: text || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: anthropicStopToOpenAI(response.stop_reason),
    }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
  };
}

export function openAIChatResponseToAnthropic(response: JsonObject, alias: string): JsonObject {
  const choice = record(Array.isArray(response.choices) ? response.choices[0] : undefined);
  const message = record(choice.message);
  const content: JsonObject[] = [];
  const text = textFromContent(message.content);
  if (text) content.push({ type: "text", text });
  if (Array.isArray(message.tool_calls)) {
    for (const rawCall of message.tool_calls) {
      const call = record(rawCall);
      const fn = record(call.function);
      let input: unknown = {};
      try { input = JSON.parse(String(fn.arguments ?? "{}")); } catch { input = { _raw: String(fn.arguments ?? "") }; }
      content.push({ type: "tool_use", id: String(call.id ?? ""), name: String(fn.name ?? ""), input });
    }
  }
  const usage = record(response.usage);
  return {
    id: String(response.id ?? `msg_${crypto.randomUUID()}`),
    type: "message",
    role: "assistant",
    model: alias,
    content,
    stop_reason: openAIStopToAnthropic(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: Number(usage.prompt_tokens ?? 0),
      output_tokens: Number(usage.completion_tokens ?? 0),
    },
  };
}

export function anthropicResponseToOpenAIResponses(response: JsonObject, alias: string): JsonObject {
  const content = Array.isArray(response.content) ? response.content : [];
  const output: JsonObject[] = [];
  const text = content.filter((part) => record(part).type === "text").map((part) => String(record(part).text ?? "")).join("");
  if (text) {
    output.push({
      id: `msg_${crypto.randomUUID()}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  for (const rawPart of content) {
    const part = record(rawPart);
    if (part.type === "tool_use") {
      output.push({
        id: `fc_${crypto.randomUUID()}`,
        type: "function_call",
        status: "completed",
        call_id: String(part.id ?? ""),
        name: String(part.name ?? ""),
        arguments: JSON.stringify(part.input ?? {}),
      });
    }
  }
  const usage = record(response.usage);
  const inputTokens = Number(usage.input_tokens ?? 0);
  const outputTokens = Number(usage.output_tokens ?? 0);
  return {
    id: `resp_${crypto.randomUUID()}`,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: response.stop_reason === "max_tokens" ? "incomplete" : "completed",
    error: null,
    incomplete_details: response.stop_reason === "max_tokens" ? { reason: "max_output_tokens" } : null,
    instructions: null,
    model: alias,
    output,
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
  };
}

export function anthropicStopToOpenAI(reason: unknown): string {
  switch (reason) {
    case "max_tokens": return "length";
    case "tool_use": return "tool_calls";
    case "stop_sequence": return "stop";
    case "refusal": return "content_filter";
    default: return "stop";
  }
}

export function openAIStopToAnthropic(reason: unknown): string {
  switch (reason) {
    case "length": return "max_tokens";
    case "tool_calls": return "tool_use";
    case "content_filter": return "refusal";
    default: return "end_turn";
  }
}
