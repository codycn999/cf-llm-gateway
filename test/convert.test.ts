import { describe, expect, it } from "vitest";
import {
  anthropicResponseToOpenAIChat,
  anthropicToOpenAIChat,
  openAIChatResponseToAnthropic,
  openAIChatToAnthropic,
} from "../src/convert";
import { anthropicStreamToOpenAIChat, openAIChatStreamToAnthropic, SseDecoder } from "../src/sse";

function source(text: string, splitAt = text.length): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text.slice(0, splitAt)));
      if (splitAt < text.length) controller.enqueue(encoder.encode(text.slice(splitAt)));
      controller.close();
    },
  });
}

async function read(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new TextDecoder().decode(await new Response(stream).arrayBuffer());
}

describe("request conversion", () => {
  it("maps OpenAI messages and tools to Anthropic", () => {
    const converted = openAIChatToAnthropic({
      model: "friendly",
      messages: [
        { role: "developer", content: "Be exact" },
        { role: "user", content: "Weather?" },
      ],
      tools: [{ type: "function", function: { name: "weather", parameters: { type: "object" } } }],
      tool_choice: "required",
      max_completion_tokens: 100,
    }, "claude-real");
    expect(converted).toMatchObject({
      model: "claude-real",
      system: "Be exact",
      max_tokens: 100,
      tool_choice: { type: "any" },
    });
    expect(converted.tools).toEqual([{ name: "weather", input_schema: { type: "object" } }]);
  });

  it("maps Anthropic tool blocks to OpenAI", () => {
    const converted = anthropicToOpenAIChat({
      model: "friendly",
      max_tokens: 100,
      messages: [{
        role: "assistant",
        content: [
          { type: "text", text: "Calling" },
          { type: "tool_use", id: "tool_1", name: "weather", input: { city: "Paris" } },
        ],
      }],
    }, "gpt-real");
    expect(converted.model).toBe("gpt-real");
    expect(converted.messages).toEqual([{
      role: "assistant",
      content: [{ type: "text", text: "Calling" }],
      tool_calls: [{ id: "tool_1", type: "function", function: { name: "weather", arguments: "{\"city\":\"Paris\"}" } }],
    }]);
  });
});

describe("response conversion", () => {
  it("maps an Anthropic response to OpenAI Chat", () => {
    const result = anthropicResponseToOpenAIChat({
      id: "msg_1",
      content: [{ type: "text", text: "Hello" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 2, output_tokens: 3 },
    }, "alias");
    expect(result).toMatchObject({
      id: "msg_1",
      model: "alias",
      choices: [{ message: { content: "Hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    });
  });

  it("maps an OpenAI response to Anthropic", () => {
    const result = openAIChatResponseToAnthropic({
      id: "chat_1",
      choices: [{ message: { content: "Hello" }, finish_reason: "length" }],
      usage: { prompt_tokens: 2, completion_tokens: 3 },
    }, "alias");
    expect(result).toMatchObject({
      id: "chat_1",
      model: "alias",
      content: [{ type: "text", text: "Hello" }],
      stop_reason: "max_tokens",
      usage: { input_tokens: 2, output_tokens: 3 },
    });
  });
});

describe("stream conversion", () => {
  it("parses an SSE frame split across chunks", () => {
    const parser = new SseDecoder();
    expect(parser.push("event: ping\nda")).toEqual([]);
    expect(parser.push("ta: {\"type\":\"ping\"}\n\n")).toEqual([
      { event: "ping", data: "{\"type\":\"ping\"}" },
    ]);
  });

  it("converts Anthropic text streaming to OpenAI chunks", async () => {
    const input = [
      "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\"}}\n\n",
      "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Hi\"}}\n\n",
      "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":1}}\n\n",
      "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
    ].join("");
    const output = await read(anthropicStreamToOpenAIChat(source(input, 37), "alias"));
    expect(output).toContain('"content":"Hi"');
    expect(output).toContain('"finish_reason":"stop"');
    expect(output).toContain("data: [DONE]");
  });

  it("converts OpenAI text streaming to Anthropic events", async () => {
    const input = [
      'data: {"choices":[{"delta":{"role":"assistant","content":"Hi"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"completion_tokens":1}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const output = await read(openAIChatStreamToAnthropic(source(input, 19), "alias"));
    expect(output).toContain("event: message_start");
    expect(output).toContain('"type":"text_delta","text":"Hi"');
    expect(output).toContain('"stop_reason":"end_turn"');
    expect(output).toContain("event: message_stop");
  });
});
