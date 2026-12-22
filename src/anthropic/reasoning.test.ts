import { describe, expect, test } from "bun:test";
import { reasoningFromBody } from "./reasoning";

// Claude Code 2.1.355 sends these as system messages, sometimes appended
// to environment information in the same text block.
const on = "Ultracode is on: optimize for the most exhaustive, correct answer — not the fastest or cheapest.";
const off = "Ultracode is off — the Workflow tool's standard opt-in rule applies again.";
const keyword = 'The user included the keyword "ultracode", opting this turn into multi-agent orchestration — use the Workflow tool to fulfill the request.';
const prompt = { role: "user", content: "Hello" };

describe("Claude Code reasoning", () => {
  test("reads only explicit effort, independently of adaptive thinking", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
      expect(reasoningFromBody({ output_config: { effort }, thinking: { type: "adaptive" } }))
        .toEqual({ reasoningLevel: effort, ultracode: false });
    }
    expect(reasoningFromBody({ output_config: { effort: " XHIGH " } }).reasoningLevel).toBe("xhigh");
    for (const body of [null, { thinking: { type: "enabled", budget_tokens: 8000 } }, { output_config: { effort: 5 } }]) {
      expect(reasoningFromBody(body)).toEqual({ reasoningLevel: null, ultracode: false });
    }
  });

  test("session notices persist across turns until the latest switch off", () => {
    const body = {
      output_config: { effort: "medium" },
      messages: [
        prompt,
        { role: "system", content: [{ type: "text", text: "# Environment\n\n" + on }] },
        { role: "assistant", content: "Hello" },
        prompt,
      ],
    };
    expect(reasoningFromBody(body)).toEqual({ reasoningLevel: "medium", ultracode: true });
    body.messages.push({ role: "system", content: off });
    expect(reasoningFromBody(body)).toEqual({ reasoningLevel: "medium", ultracode: false });
  });

  test("recognizes Ultracode without assigning a made-up effort level", () => {
    for (const body of [
      { output_config: { effort: "ultracode" } },
      { ultracode: true },
      { messages: [{ role: "user", content: `<system-reminder>\n${on}\n</system-reminder>` }] },
    ]) {
      expect(reasoningFromBody(body)).toEqual({ reasoningLevel: null, ultracode: true });
    }
  });

  test("keyword activation includes tool continuations but expires on a new prompt", () => {
    const messages = [prompt, { role: "system", content: keyword }];
    expect(reasoningFromBody({ messages }).ultracode).toBe(true);
    const continued = [
      ...messages,
      { role: "assistant", content: [{ type: "tool_use", name: "Workflow" }] },
      { role: "user", content: [
        { type: "tool_result", content: "Done" },
        { type: "text", text: "<system-reminder>Time updated</system-reminder>" },
      ] },
    ];
    expect(reasoningFromBody({ messages: continued }).ultracode).toBe(true);
    expect(reasoningFromBody({ messages: [...continued, { role: "assistant", content: "Done" }, prompt] }).ultracode).toBe(false);
  });

  test("ignores ordinary mentions, tool definitions and assistant history", () => {
    expect(reasoningFromBody({
      tools: [{ name: "Workflow", description: on }],
      messages: [
        { role: "user", content: 'Explain the keyword "ultracode"' },
        { role: "assistant", content: on },
        { role: "user", content: [{ type: "text", text: keyword }] },
      ],
    }).ultracode).toBe(false);
  });
});
