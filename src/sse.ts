import { anthropicStopToOpenAI, openAIStopToAnthropic } from "./convert";
import type { JsonObject } from "./types";

interface SseEvent {
  event?: string;
  data: string;
}

function record(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

export class SseDecoder {
  private buffer = "";

  push(chunk: string, flush = false): SseEvent[] {
    this.buffer += chunk.replace(/\r\n/g, "\n");
    const frames = this.buffer.split("\n\n");
    const remainder = frames.pop() ?? "";
    this.buffer = flush ? "" : remainder;
    if (flush && remainder) frames.push(remainder);

    const events: SseEvent[] = [];
    for (const frame of frames) {
      if (!frame.trim()) continue;
      let event: string | undefined;
      const data: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith(":")) continue;
        if (line.startsWith("event:")) event = line.slice(6).trim();
        if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) events.push({ event, data: data.join("\n") });
    }
    return events;
  }
}

function sse(data: unknown, event?: string): string {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ""}data: ${payload}\n\n`;
}

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function json(data: string): JsonObject {
  try { return record(JSON.parse(data)); } catch { return {}; }
}

export function anthropicStreamToOpenAIChat(
  source: ReadableStream<Uint8Array>,
  alias: string,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const parser = new SseDecoder();
  const created = Math.floor(Date.now() / 1000);
  let id = `chatcmpl_${crypto.randomUUID()}`;
  let started = false;
  let finished = false;
  let inputTokens = 0;
  let nextToolIndex = 0;
  const toolIndexes = new Map<number, number>();

  const chunk = (delta: JsonObject, finishReason: string | null = null, usage?: JsonObject): string => sse({
    id,
    object: "chat.completion.chunk",
    created,
    model: alias,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  });

  const processEvent = (event: SseEvent): string => {
    const value = json(event.data);
    const type = String(value.type ?? event.event ?? "");
    if (type === "message_start") {
      const message = record(value.message);
      if (typeof message.id === "string") id = message.id;
      inputTokens = Number(record(message.usage).input_tokens ?? 0);
      started = true;
      return chunk({ role: "assistant", content: "" });
    }
    if (type === "content_block_start") {
      const block = record(value.content_block);
      if (block.type === "tool_use") {
        const anthropicIndex = Number(value.index ?? 0);
        const toolIndex = nextToolIndex++;
        toolIndexes.set(anthropicIndex, toolIndex);
        return chunk({
          tool_calls: [{
            index: toolIndex,
            id: String(block.id ?? ""),
            type: "function",
            function: { name: String(block.name ?? ""), arguments: "" },
          }],
        });
      }
      return "";
    }
    if (type === "content_block_delta") {
      const delta = record(value.delta);
      if (delta.type === "text_delta") return chunk({ content: String(delta.text ?? "") });
      if (delta.type === "thinking_delta") return chunk({ reasoning_content: String(delta.thinking ?? "") });
      if (delta.type === "input_json_delta") {
        const toolIndex = toolIndexes.get(Number(value.index ?? 0)) ?? 0;
        return chunk({ tool_calls: [{ index: toolIndex, function: { arguments: String(delta.partial_json ?? "") } }] });
      }
      return "";
    }
    if (type === "message_delta") {
      const delta = record(value.delta);
      const usage = record(value.usage);
      finished = true;
      const completionTokens = Number(usage.output_tokens ?? 0);
      return chunk({}, anthropicStopToOpenAI(delta.stop_reason), {
        prompt_tokens: inputTokens,
        completion_tokens: completionTokens,
        total_tokens: inputTokens + completionTokens,
      });
    }
    if (type === "message_stop") {
      if (!finished) finished = true;
      return sse("[DONE]");
    }
    if (type === "error") {
      finished = true;
      const error = record(value.error);
      return sse({ error: { message: String(error.message ?? "Upstream stream error"), type: String(error.type ?? "api_error") } }) + sse("[DONE]");
    }
    return "";
  };

  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(input, controller) {
      const events = parser.push(decoder.decode(input, { stream: true }));
      for (const event of events) {
        const output = processEvent(event);
        if (output) controller.enqueue(bytes(output));
      }
    },
    flush(controller) {
      for (const event of parser.push(decoder.decode(), true)) {
        const output = processEvent(event);
        if (output) controller.enqueue(bytes(output));
      }
      if (!started) controller.enqueue(bytes(chunk({ role: "assistant", content: "" })));
      if (!finished) controller.enqueue(bytes(chunk({}, "stop") + sse("[DONE]")));
    },
  }));
}

interface BufferedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export function openAIChatStreamToAnthropic(
  source: ReadableStream<Uint8Array>,
  alias: string,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const parser = new SseDecoder();
  const id = `msg_${crypto.randomUUID()}`;
  let started = false;
  let finished = false;
  let textOpen = false;
  let nextBlockIndex = 0;
  let outputTokens = 0;
  const tools = new Map<number, BufferedToolCall>();

  const start = (): string => {
    if (started) return "";
    started = true;
    return sse({
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model: alias,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }, "message_start");
  };

  const closeText = (): string => {
    if (!textOpen) return "";
    textOpen = false;
    return sse({ type: "content_block_stop", index: 0 }, "content_block_stop");
  };

  const emitTools = (): string => {
    let output = "";
    for (const [toolIndex, tool] of [...tools.entries()].sort(([left], [right]) => left - right)) {
      const blockIndex = nextBlockIndex++;
      output += sse({
        type: "content_block_start",
        index: blockIndex,
        content_block: { type: "tool_use", id: tool.id || `toolu_${crypto.randomUUID()}`, name: tool.name, input: {} },
      }, "content_block_start");
      output += sse({
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "input_json_delta", partial_json: tool.arguments || "{}" },
      }, "content_block_delta");
      output += sse({ type: "content_block_stop", index: blockIndex }, "content_block_stop");
      tools.delete(toolIndex);
    }
    return output;
  };

  const finish = (reason: unknown): string => {
    if (finished) return "";
    finished = true;
    return closeText() + emitTools() +
      sse({
        type: "message_delta",
        delta: { stop_reason: openAIStopToAnthropic(reason), stop_sequence: null },
        usage: { output_tokens: outputTokens },
      }, "message_delta") +
      sse({ type: "message_stop" }, "message_stop");
  };

  const processEvent = (event: SseEvent): string => {
    if (event.data === "[DONE]") return start() + finish("stop");
    const value = json(event.data);
    if (value.error) {
      const error = record(value.error);
      finished = true;
      return start() + sse({ type: "error", error: { type: "api_error", message: String(error.message ?? "Upstream stream error") } }, "error");
    }
    const choice = record(Array.isArray(value.choices) ? value.choices[0] : undefined);
    const delta = record(choice.delta);
    const usage = record(value.usage);
    if (usage.completion_tokens !== undefined) outputTokens = Number(usage.completion_tokens);

    let output = start();
    if (typeof delta.content === "string" && delta.content) {
      if (!textOpen) {
        textOpen = true;
        nextBlockIndex = Math.max(nextBlockIndex, 1);
        output += sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start");
      }
      output += sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: delta.content } }, "content_block_delta");
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const rawCall of delta.tool_calls) {
        const call = record(rawCall);
        const index = Number(call.index ?? 0);
        const fn = record(call.function);
        const current = tools.get(index) ?? { id: "", name: "", arguments: "" };
        if (typeof call.id === "string") current.id = call.id;
        if (typeof fn.name === "string") current.name += fn.name;
        if (typeof fn.arguments === "string") current.arguments += fn.arguments;
        tools.set(index, current);
      }
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) output += finish(choice.finish_reason);
    return output;
  };

  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(input, controller) {
      for (const event of parser.push(decoder.decode(input, { stream: true }))) {
        const output = processEvent(event);
        if (output) controller.enqueue(bytes(output));
      }
    },
    flush(controller) {
      for (const event of parser.push(decoder.decode(), true)) {
        const output = processEvent(event);
        if (output) controller.enqueue(bytes(output));
      }
      const output = start() + finish("stop");
      if (output) controller.enqueue(bytes(output));
    },
  }));
}
