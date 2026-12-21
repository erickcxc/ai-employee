// Claude as the text model: everything Mike reads and writes. The voice on calls and the search
// embeddings stay with OpenAI. Any answer that is not finished JSON is an error, and every caller already
// treats an error as "not checked": nothing is approved, sorted or drafted from half an answer.
import type { Llm } from "./index";

const FENCE = /^```(?:json)?\s*\n([\s\S]*)\n```$/;

export function claudeLlm(key: string, defaultModel: string): Llm {
  return {
    kind: "live",
    async json<T>({ system, user, model, schema }: Parameters<Llm["json"]>[0]) {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2026-10-21", "Content-Type": "application/json" },
        body: JSON.stringify({
          model: model ?? defaultModel,
          // Thinking counts toward this, so it is well above the short answers asked for here.
          max_tokens: 4096,
          system,
          messages: [{ role: "user", content: user }],
          output_config: { effort: "low", ...(schema ? { format: { type: "json_schema", schema } } : {}) },
        }),
      });
      if (!res.ok) throw new Error(`llm status ${res.status}`);
      const data = (await res.json()) as { stop_reason?: string; content?: { type: string; text?: string }[] };
      // A refusal or a cut-off answer also comes back as a 200.
      if (data.stop_reason !== "end_turn") throw new Error(`llm stopped: ${data.stop_reason}`);
      const text = (data.content?.filter((b) => b.type === "text").at(-1)?.text ?? "").trim();
      return JSON.parse(FENCE.exec(text)?.[1] ?? text) as T;
    },
  };
}
