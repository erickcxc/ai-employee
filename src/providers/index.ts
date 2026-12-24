// Every outside service Mike touches sits behind one of these interfaces, so the whole system runs
// locally on synthetic ones (PROVIDERS=synthetic) and swaps to real services with env vars alone. Live mode fails
// closed: a missing key is an error naming the variable, never a silent fallback. Live SMS needs its
// own switch (SMS_LIVE=1), so a test run can never text a real phone.

import { synthetic } from "@/server/mode";
import { claudeLlm } from "./claude";
import { gmailInbox } from "./gmail";

export type Env = Record<string, string | undefined>;

export interface Voice {
  kind: "fake" | "live";
  /** Starts a voice call from the browser's WebRTC offer. The API key stays on the server. */
  startCall(input: { sdp: string; session: Record<string, unknown> }): Promise<{ sdp: string }>;
  started: { session: Record<string, unknown> }[];
}

export interface Llm {
  kind: "fake" | "live";
  /** One model call that must return JSON. */
  json<T = unknown>(input: { system: string; user: string; model?: string }): Promise<T>;
}

/** The provider answered and refused, so nothing went out and a retry is safe. Any other error means
 *  nobody knows: the message may have left before the connection dropped. */
export class NotSent extends Error {}
/** Under the two minutes after which the app calls a send stuck (src/review/approvals.ts). */
const SEND_TIMEOUT_MS = 20_000;

export interface Sms {
  kind: "fake" | "live";
  send(msg: { to: string; body: string }): Promise<{ id: string }>;
  sent: { to: string; body: string }[];
}

export interface Email {
  /** "off": live mode with no email provider set up. Every send is refused, never quietly dropped. */
  kind: "fake" | "live" | "off";
  /** Several people get one email, addressed to all of them. */
  send(msg: { to: string | string[]; subject: string; text: string }): Promise<{ id: string }>;
  sent: { to: string | string[]; subject: string; text: string }[];
}

/** Turns text into vectors for knowledge search. `model` is stored on each chunk, so a search only
 *  compares vectors made by the same model. */
export interface Embedder {
  kind: "fake" | "live";
  model: string;
  dims: number;
  embed(texts: string[]): Promise<number[][]>;
}

/** One incoming email, in the same shape whichever mailbox it came from. */
export type InboxEmail = {
  id: string;
  receivedAt: Date;
  /** The sender's address, lowercased, or "" when it cannot be read. */
  address: string;
  name: string;
  /** The mailbox provider's own check says the address is not forged. */
  verified: boolean;
  subject: string;
  body: string;
  truncated: boolean;
  attachments: number;
  inSpam: boolean;
  /** Sent by a machine: a mailing list, a web form, an auto-reply. */
  automated: boolean;
};

/** The owner's mailbox, read only. `token` is the owner's grant; `cursor` is how far Mike has read. */
export interface Inbox {
  /** "off" is a live app with no mailbox keys: there is nothing to connect. */
  kind: "fake" | "live" | "off";
  authUrl(input: { state: string; challenge: string; redirect: string }): string;
  connect(input: { code: string; verifier: string; redirect: string }): Promise<{ token: string; address: string }>;
  /** Asks to be woken on new mail. Runs out after a week, so the daily job renews it. */
  watch(token: string): Promise<{ cursor: string; until: Date }>;
  changes(token: string, cursor: string): Promise<{ ids: string[]; cursor: string; more: boolean }>;
  /** Everything after a time, for when the cursor is too old to continue from. */
  since(token: string, after: Date): Promise<{ ids: string[]; cursor: string }>;
  /** Null when the email is gone, or is not incoming mail. */
  get(token: string, id: string): Promise<InboxEmail | null>;
  disconnect(token: string): Promise<void>;
  verifyPush(authorization: string | null): Promise<boolean>;
  /** Opens the email in the owner's own mailbox. */
  link(address: string, id: string): string | null;
}

export interface Providers {
  voice: Voice;
  llm: Llm;
  sms: Sms;
  email: Email;
  embedder: Embedder;
  inbox: Inbox;
}

/** Scripted answers for the fake model, consumed in order. */
export type Script = { llm?: unknown[] };

const need = (env: Env, name: string) => {
  const v = env[name];
  if (!v) throw new Error(`${name} is required when PROVIDERS=live`);
  return v;
};

function fakeVoice(): Voice {
  const started: Voice["started"] = [];
  return {
    kind: "fake",
    started,
    async startCall({ session }) {
      started.push({ session });
      return { sdp: "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=fake\r\n" };
    },
  };
}

function fakeLlm(script: unknown[] = []): Llm {
  const queue = [...script];
  return {
    kind: "fake",
    async json<T>() {
      if (!queue.length) throw new Error("fake llm: no scripted answer left");
      return queue.shift() as T;
    },
  };
}

function fakeSms(): Sms {
  const sent: Sms["sent"] = [];
  return { kind: "fake", sent, async send(m) { sent.push(m); return { id: `fake_sms_${sent.length}` }; } };
}

function fakeEmail(): Email {
  const sent: Email["sent"] = [];
  return { kind: "fake", sent, async send(m) { sent.push(m); return { id: `fake_email_${sent.length}` }; } };
}

const emailOff = (): Email => ({ kind: "off", sent: [], send: () => Promise.reject(new NotSent("email is not set up: set RESEND_API_KEY and EMAIL_FROM")) });

/** A mailbox with nothing in it. Connecting works locally with no Google account: the sign-in address
 *  goes straight back to the app. */
function fakeInbox(): Inbox {
  return {
    kind: "fake",
    authUrl: ({ state, redirect }) => `${redirect}?${new URLSearchParams({ code: "fake", state })}`,
    connect: async () => ({ token: "fake", address: "office@brightwater.example" }),
    watch: async () => ({ cursor: "1", until: new Date(Date.now() + 7 * 86_400_000) }),
    changes: async (_token, cursor) => ({ ids: [], cursor, more: false }),
    since: async () => ({ ids: [], cursor: "1" }),
    get: async () => null,
    disconnect: async () => {},
    verifyPush: async () => false,
    link: () => null,
  };
}

const inboxOff = (): Inbox => ({ ...fakeInbox(), kind: "off", connect: () => Promise.reject(new Error("Gmail is not set up on this server")) });

export const EMBED_DIMS = 1536;

/** A deterministic hashed bag of words: no network, same text always gives the same vector. Good
 *  enough to exercise the vector path in tests; it knows no synonyms, so it never gates a result. */
export function fakeEmbedder(): Embedder {
  const hash = (w: string) => {
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
    return h >>> 0;
  };
  const one = (t: string) => {
    const v = new Array<number>(EMBED_DIMS).fill(0);
    for (const w of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      const h = hash(w);
      v[h % EMBED_DIMS] += h & 0x80000000 ? -1 : 1;
    }
    const norm = Math.hypot(...v);
    if (!norm) v[0] = 1;
    return norm ? v.map((x) => x / norm) : v;
  };
  return { kind: "fake", model: "test-hash-v1", dims: EMBED_DIMS, embed: async (texts) => texts.map(one) };
}

const OPENAI = "https://api.openai.com/v1";

function liveVoice(key: string): Voice {
  return {
    kind: "live",
    started: [],
    async startCall({ sdp, session }) {
      const res = await fetch(`${OPENAI}/live/sessions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ session, transport: { type: "webrtc", sdp } }),
      });
      const data = (await res.json()) as { transport?: { sdp?: string }; error?: { message?: string } };
      if (!res.ok || !data.transport?.sdp) throw new Error(`voice session failed: ${res.status} ${data.error?.message ?? ""}`.trim());
      return { sdp: data.transport.sdp };
    },
  };
}

function liveLlm(key: string, defaultModel: string): Llm {
  return {
    kind: "live",
    async json<T>({ system, user, model }: { system: string; user: string; model?: string }) {
      const res = await fetch(`${OPENAI}/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: model ?? defaultModel,
          instructions: system,
          // JSON mode needs the word JSON in the input itself.
          input: `Reply in JSON. ${user}`,
          text: { format: { type: "json_object" } },
          reasoning: { effort: "low" },
          // Not kept by the provider after the reply (docs/compliance/subprocessors.md).
          store: false,
        }),
      });
      if (!res.ok) throw new Error(`llm status ${res.status}`);
      const data = (await res.json()) as { output_text?: string; output?: { content?: { text?: string }[] }[] };
      const raw = data.output_text ?? data.output?.flatMap((o) => o.content ?? []).map((c) => c.text ?? "").join("") ?? "";
      return JSON.parse(raw) as T;
    },
  };
}

export function liveEmbedder(key: string, model: string): Embedder {
  return {
    kind: "live",
    model,
    dims: EMBED_DIMS,
    async embed(texts) {
      if (!texts.length) return [];
      const res = await fetch(`${OPENAI}/embeddings`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, input: texts, dimensions: EMBED_DIMS }),
      });
      if (!res.ok) throw new Error(`embeddings status ${res.status}`);
      const data = (await res.json()) as { data?: { index: number; embedding: number[] }[] };
      const rows = data.data ?? [];
      if (rows.length !== texts.length || rows.some((r) => r.embedding?.length !== EMBED_DIMS)) throw new Error("embeddings malformed");
      return [...rows].sort((a, b) => a.index - b.index).map((r) => r.embedding);
    },
  };
}

function liveSms(env: Env): Sms {
  const sid = need(env, "TWILIO_ACCOUNT_SID");
  const token = need(env, "TWILIO_AUTH_TOKEN");
  const from = need(env, "TWILIO_FROM_NUMBER");
  return {
    kind: "live",
    sent: [],
    async send({ to, body }) {
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: "POST",
        headers: { Authorization: `Basic ${btoa(`${sid}:${token}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ To: to, From: from, Body: body }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (res.status >= 400 && res.status < 500) throw new NotSent(`sms status ${res.status}`);
      const data = (await res.json()) as { sid?: string };
      if (!res.ok || !data.sid) throw new Error(`sms status ${res.status}`);
      return { id: data.sid };
    },
  };
}

function liveEmail(env: Env): Email {
  const key = need(env, "RESEND_API_KEY");
  const from = need(env, "EMAIL_FROM");
  return {
    kind: "live",
    sent: [],
    async send({ to, subject, text }) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from, to, subject, text }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (res.status >= 400 && res.status < 500) throw new NotSent(`email status ${res.status}`);
      const data = (await res.json()) as { id?: string };
      if (!res.ok || !data.id) throw new Error(`email status ${res.status}`);
      return { id: data.id };
    },
  };
}

/** Who reads and writes Mike's text. Chosen by name, never guessed from which keys are set. */
function textModel(env: Env, openaiKey: string): Llm {
  const who = env.TEXT_MODEL_PROVIDER || "openai";
  if (who === "openai") return liveLlm(openaiKey, env.OPENAI_MODEL || "gpt-5.4-mini");
  if (who !== "claude") throw new Error(`TEXT_MODEL_PROVIDER must be "openai" or "claude", got "${who}"`);
  return claudeLlm(need(env, "ANTHROPIC_API_KEY"), env.ANTHROPIC_MODEL || "claude-opus-5-6");
}

export function providers(env: Env = process.env, script: Script = {}): Providers {
  if (synthetic(env)) return { voice: fakeVoice(), llm: fakeLlm(script.llm), sms: fakeSms(), email: fakeEmail(), embedder: fakeEmbedder(), inbox: fakeInbox() };
  if (env.PROVIDERS !== "live") throw new Error(`PROVIDERS must be "synthetic" or "live", got "${env.PROVIDERS}"`);

  const key = need(env, "OPENAI_API_KEY");
  return {
    voice: liveVoice(key),
    llm: textModel(env, key),
    sms: env.SMS_LIVE === "1" ? liveSms(env) : fakeSms(),
    email: env.RESEND_API_KEY && env.EMAIL_FROM ? liveEmail(env) : emailOff(),
    embedder: liveEmbedder(key, env.OPENAI_EMBED_MODEL ?? "text-embedding-3-small"),
    inbox: env.GMAIL_CLIENT_ID ? gmailInbox(env) : inboxOff(),
  };
}
