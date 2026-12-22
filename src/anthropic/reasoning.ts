export const REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export interface RequestReasoning {
  reasoningLevel: ReasoningLevel | null;
  ultracode: boolean;
}

export function isReasoningLevel(value: unknown): value is ReasoningLevel {
  return REASONING_LEVELS.some((level) => level === value);
}

export function reasoningFromBody(body: unknown): RequestReasoning {
  if (!isRecord(body)) return { reasoningLevel: null, ultracode: false };
  const effort = isRecord(body.output_config) ? body.output_config.effort : null;
  const level = typeof effort === "string" ? effort.trim().toLowerCase() : null;
  return {
    reasoningLevel: isReasoningLevel(level) ? level : null,
    ultracode: level === "ultracode" || body.ultracode === true || hasUltracodeReminder(body),
  };
}

// Claude Code sends the actual effort even in Ultracode mode. Read its system
// notices in order. Tool descriptions mention Ultracode even when disabled,
// and old notices stay in the conversation.
function hasUltracodeReminder(body: Record<string, unknown>): boolean {
  let session = false;
  let turn = false;
  const notice = /^Ultracode is (on|off)\b|^The user included the keyword "ultracode", opting this turn\b/gim;
  function readNotice(text: string) {
    for (const match of text.matchAll(notice)) {
      if (match[1]) {
        session = match[1].toLowerCase() === "on";
        turn = false;
      } else {
        turn = true;
      }
    }
  }

  for (const text of textBlocks(body.system)) readNotice(text);
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!isRecord(message)) continue;
      if (message.role === "system") {
        for (const text of textBlocks(message.content)) readNotice(text);
      } else if (message.role === "user") {
        // A keyword opts in one prompt, including its tool-result continuations.
        const texts = textBlocks(message.content);
        if (turn && texts.some((text) => !text.startsWith("<system-reminder>"))) turn = false;
        for (const text of texts) {
          if (text.startsWith("<system-reminder>")) readNotice(text);
        }
      }
    }
  }
  return session || turn;
}

function textBlocks(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
