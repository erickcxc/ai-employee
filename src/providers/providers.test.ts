import { describe, expect, test, spyOn } from "bun:test";
import { NotSent, providers } from "./index";

describe("providers", () => {
  test("fake mode needs no keys and records every send instead of sending it", async () => {
    const p = providers({ PROVIDERS: "fake" });
    await p.sms.send({ to: "+15550100001", body: "Running ten minutes late." });
    await p.email.send({ to: "owner@brightwater.example", subject: "Briefing", text: "Three jobs today." });
    expect(p.sms.sent).toEqual([{ to: "+15550100001", body: "Running ten minutes late." }]);
    expect(p.email.sent).toHaveLength(1);
    // The call page turns its button off, and Mike says what to set, by these two.
    expect([p.voice.kind, p.llm.kind]).toEqual(["fake", "fake"]);
  });

  test("the voice model is started on the server: the browser sends an offer and gets an answer, never a key", async () => {
    const p = providers({ PROVIDERS: "fake" });
    const answer = await p.voice.startCall({ sdp: "v=0 offer", session: { model: "m" } });
    expect(answer.sdp.startsWith("v=")).toBe(true);
    expect(p.voice.started).toHaveLength(1);
  });

  test("the model's answers come from a script, so tests are repeatable", async () => {
    const p = providers({ PROVIDERS: "fake" }, { llm: [{ verdict: "pass", reasons: [] }] });
    expect(await p.llm.json({ system: "s", user: "u" })).toEqual({ verdict: "pass", reasons: [] });
    await expect(p.llm.json({ system: "s", user: "u" })).rejects.toThrow("no scripted answer");
  });

  test("live mode fails closed when a key is missing, naming the variable, never a value", () => {
    expect(() => providers({ PROVIDERS: "live" })).toThrow("OPENAI_API_KEY");
  });

  test("live SMS stays off unless explicitly enabled, so nothing reaches a real phone by accident", () => {
    // Twilio is fully set up here: only SMS_LIVE=1 may turn it on.
    const twilio = { PROVIDERS: "live", OPENAI_API_KEY: "test", TWILIO_ACCOUNT_SID: "AC-test", TWILIO_AUTH_TOKEN: "test", TWILIO_FROM_NUMBER: "+12175550100" };
    for (const SMS_LIVE of [undefined, "", "0", "true"]) expect(providers({ ...twilio, SMS_LIVE }).sms.kind).toBe("fake");
    expect(providers({ ...twilio, SMS_LIVE: "1" }).sms.kind).toBe("live");
  });

  test("live mode with no email provider refuses every email, so nothing is marked sent that was not", async () => {
    const live = { PROVIDERS: "live", OPENAI_API_KEY: "test" };
    // Half set up counts as not set up, and does not stop the rest of the app.
    for (const half of [{}, { RESEND_API_KEY: "test" }, { EMAIL_FROM: "mike@brightwater.example" }]) expect(providers({ ...live, ...half }).email.kind).toBe("off");
    const { email } = providers(live);
    await expect(email.send({ to: "sam@brightwater.example", subject: "hi", text: "hi" })).rejects.toBeInstanceOf(NotSent);
  });

  test("only an answer that refuses the message counts as not sent; a server error or a dropped line does not", async () => {
    const live = providers({ PROVIDERS: "live", OPENAI_API_KEY: "test", SMS_LIVE: "1", TWILIO_ACCOUNT_SID: "AC-test", TWILIO_AUTH_TOKEN: "test", TWILIO_FROM_NUMBER: "+12175550100", RESEND_API_KEY: "test", EMAIL_FROM: "mike@brightwater.example" });
    const sends = [() => live.sms.send({ to: "+12175550104", body: "hi" }), () => live.email.send({ to: "sam@brightwater.example", subject: "hi", text: "hi" })];
    const real = globalThis.fetch;
    const limit = spyOn(AbortSignal, "timeout");
    try {
      for (const [reply, refused] of [
        [async () => Response.json({}, { status: 400 }), true],
        [async () => Response.json({}, { status: 503 }), false],
        [async () => { throw new Error("socket closed"); }, false],
      ] as const) {
        // Every send carries a time limit: the two-minute "stuck" rule in approvals.ts counts on it.
        globalThis.fetch = ((_: string, init: RequestInit) => { expect(init.signal).toBeInstanceOf(AbortSignal); return reply(); }) as unknown as typeof fetch;
        for (const send of sends) expect((await send().catch((e) => e)) instanceof NotSent).toBe(refused);
      }
      expect(limit.mock.calls.length).toBe(6);
      expect(Math.max(...limit.mock.calls.map(([ms]) => ms))).toBeLessThanOrEqual(60_000);
    } finally {
      globalThis.fetch = real;
      limit.mockRestore();
    }
  });

  describe("Claude as the text model", () => {
    const env = { PROVIDERS: "live", OPENAI_API_KEY: "test", TEXT_MODEL_PROVIDER: "claude", ANTHROPIC_API_KEY: "fake-test-only" };
    const answer = async (reply: object, status = 200) => {
      const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
      const real = globalThis.fetch;
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        seen.push({ url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
        return Response.json(reply, { status });
      }) as typeof fetch;
      try {
        return { got: await providers(env).llm.json({ system: "s", user: "u" }).catch((e: Error) => e.message), seen };
      } finally {
        globalThis.fetch = real;
      }
    };
    const said = (text: string, stop_reason = "end_turn") => ({ stop_reason, content: [{ type: "thinking", thinking: "" }, { type: "text", text }] });

    test("is used only when asked for by name: a key lying around changes nothing", () => {
      expect(() => providers({ ...env, ANTHROPIC_API_KEY: undefined })).toThrow("ANTHROPIC_API_KEY");
      expect(() => providers({ ...env, TEXT_MODEL_PROVIDER: "clude" })).toThrow("TEXT_MODEL_PROVIDER");
      expect(providers({ PROVIDERS: "live", OPENAI_API_KEY: "test", ANTHROPIC_API_KEY: "x" }).llm.kind).toBe("live");
    });

    test("with OpenAI chosen, nothing is sent to Anthropic even when its key is set", async () => {
      const urls: string[] = [];
      const real = globalThis.fetch;
      globalThis.fetch = (async (url: string) => { urls.push(String(url)); return Response.json({ output_text: "{}" }); }) as typeof fetch;
      try {
        await providers({ PROVIDERS: "live", OPENAI_API_KEY: "test", ANTHROPIC_API_KEY: "x" }).llm.json({ system: "s", user: "u" });
      } finally {
        globalThis.fetch = real;
      }
      expect(urls).toEqual(["https://api.openai.com/v1/responses"]);
    });

    test("sends the instructions and the data apart, and reads the JSON answer, fenced or not", async () => {
      const { got, seen } = await answer(said('{"pass":true}'));
      expect(got).toEqual({ pass: true });
      expect(seen[0].url).toBe("https://api.anthropic.com/v1/messages");
      expect(seen[0].body).toMatchObject({ model: "claude-opus-5-6", system: "s", messages: [{ role: "user", content: "u" }], output_config: { effort: "low" } });
      expect((await answer(said('```json\n{"pass":false}\n```'))).got).toEqual({ pass: false });
    });

    test("a refusal, a cut-off answer, an error or prose is an error, never a half answer", async () => {
      expect((await answer(said("", "refusal"))).got).toBe("llm stopped: refusal");
      expect((await answer(said('{"pass":true}', "max_tokens"))).got).toBe("llm stopped: max_tokens");
      expect((await answer({ error: { message: "private words" } }, 529)).got).toBe("llm status 529");
      expect(typeof (await answer(said("Sure! It passes."))).got).toBe("string");
      expect(typeof (await answer({ stop_reason: "end_turn", content: [] })).got).toBe("string");
    });
  });

  test("an unknown mode is an error, not a silent default", () => {
    expect(() => providers({ PROVIDERS: "prod" })).toThrow("PROVIDERS");
  });

  test("the fake embedder is deterministic and unit length; the live one fails closed without a key", async () => {
    const e = providers({ PROVIDERS: "fake" }).embedder;
    const [a, b] = await e.embed(["water heater warranty", "water heater warranty"]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(1536);
    expect(Math.hypot(...a)).toBeCloseTo(1, 6);
    expect(() => providers({ PROVIDERS: "live" })).toThrow("OPENAI_API_KEY");
    expect(providers({ PROVIDERS: "live", OPENAI_API_KEY: "test" }).embedder.model).toBe("text-embedding-3-small");
  });
});
