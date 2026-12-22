// The Gmail side of the inbox: sign-in with read access only, a watch that wakes the app through a
// signed Pub/Sub push, and each new email turned into one plain shape. Nothing here can send, delete,
// move or label: the only permission asked for is gmail.readonly.
import { createPublicKey, verify } from "node:crypto";
import type { Env, Inbox, InboxEmail } from "./index";

export const MAX_BODY = 8000; // characters of an email Mike keeps and reads
const MAX_HTML = 400_000;
export const MAX_BACKLOG = 1000; // emails read after a gap longer than Gmail keeps its history
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

/** The saved place in the mailbox is too old for Gmail to continue from. */
export class CursorExpired extends Error {}

type Header = { name: string; value: string };
type Part = { mimeType?: string; filename?: string; headers?: Header[]; body?: { data?: string; attachmentId?: string }; parts?: Part[] };
export type GmailMessage = { id: string; internalDate: string; labelIds?: string[]; payload?: Part };

const BLOCK = new Set(["p", "div", "br", "tr", "li", "h1", "h2", "h3", "h4", "table", "blockquote"]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Readable text from an HTML email. One pass, no backtracking, so a hostile email cannot stall it.
 *  The result is only ever read as text, never put back into a page as HTML. */
export function htmlToText(html: string): string {
  const src = html.slice(0, MAX_HTML);
  // Tag names only need A to Z. Lowercasing everything can change the length, and the two must line up.
  const lower = src.replace(/[A-Z]/g, (c) => c.toLowerCase());
  let out = "";
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf("<", i);
    if (open < 0) { out += src.slice(i); break; }
    out += src.slice(i, open);
    if (src.startsWith("<!--", open)) {
      const end = src.indexOf("-->", open + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    // "price < 100" is text, not a tag, as a browser would show it.
    if (!/[a-z/!?]/.test(lower[open + 1] ?? "")) { out += "<"; i = open + 1; continue; }
    const close = src.indexOf(">", open);
    if (close < 0) break;
    const name = /^\/?([a-z0-9]{1,20})/.exec(lower.slice(open + 1, open + 23))?.[1] ?? "";
    if (BLOCK.has(name)) out += "\n";
    i = close + 1;
    if ((name === "script" || name === "style" || name === "title") && lower[open + 1] !== "/") {
      const end = lower.indexOf(`</${name}`, i);
      if (end < 0) break;
      i = end;
    }
  }
  return out.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,6});/gi, (whole, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? whole;
    const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : " ";
  });
}

const tidy = (t: string) => t.replace(/\r/g, "").split("\n").map((l) => l.replace(/[^\S\n]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();

/** A file, or another email attached to this one. The sender decides whether it has a name. */
const isAttachment = (p: Part) =>
  !!p.filename || !!p.body?.attachmentId || p.mimeType === "message/rfc822" || !!p.headers?.some((h) => h.name.toLowerCase() === "content-disposition" && /^\s*attachment/i.test(h.value));

function bodyOf(root: Part | undefined): { text: string; attachments: number } {
  let plain: string | null = null;
  let html: string | null = null;
  let attachments = 0;
  const walk = (p: Part, depth: number) => {
    if (depth > 20) return;
    if (isAttachment(p)) { attachments++; return; }
    const data = p.body?.data ? Buffer.from(p.body.data, "base64url").toString("utf8") : null;
    if (data !== null && p.mimeType === "text/plain") plain ??= data;
    if (data !== null && p.mimeType === "text/html") html ??= data;
    for (const c of p.parts ?? []) walk(c, depth + 1);
  };
  if (root) walk(root, 0);
  // An empty plain part next to real HTML is common in marketing tools and web forms.
  const text = tidy(plain ?? "") || tidy(htmlToText(html ?? ""));
  return { text, attachments };
}

/** "Dana Cole <dana@mail.example>" gives the address inside the last brackets, lowercased. */
export function parseFrom(value: string): { address: string; name: string } {
  const v = value.replace(/\s+/g, " ").trim();
  const open = v.lastIndexOf("<");
  const inside = open >= 0 && v.endsWith(">") ? v.slice(open + 1, -1).trim() : v;
  const address = /^[^\s@<>,;"]{1,64}@[^\s@<>,;"]{1,190}$/.test(inside) ? inside.toLowerCase() : "";
  return { address, name: open > 0 ? v.slice(0, open).replace(/"/g, "").trim().slice(0, 80) : "" };
}

/** True only when Gmail itself says the From domain passed DMARC. A sender can add lookalike headers, so
 *  only the first one counts, it must be Google's, and quoted text and comments, where a sender's own
 *  words can appear, are removed before reading it. Anything unexpected is "not verified". */
export function senderVerified(headers: Header[], address: string): boolean {
  const all = (n: string) => headers.filter((h) => h.name.toLowerCase() === n);
  const first = all("authentication-results")[0]?.value;
  const domain = address.split("@")[1];
  if (!first || !domain || all("from").length !== 1) return false;
  const bare = first.replace(/"[^"]*"/g, " ").replace(/\([^()]*\)/g, " ");
  if (/["()\\]/.test(bare)) return false;
  const [server, ...results] = bare.split(";").map((s) => s.trim());
  if (server !== "mx.google.com") return false;
  const dmarc = results.filter((r) => /^dmarc\s*=/i.test(r));
  if (dmarc.length !== 1) return false;
  const [verdict, ...props] = dmarc[0].split(/\s+/);
  return verdict.toLowerCase() === "dmarc=pass" && props.some((p) => p.toLowerCase() === `header.from=${domain}`);
}

/** One incoming email in the app's own shape, or null for mail that is not incoming (sent, draft, trash). */
export function readMessage(m: GmailMessage): InboxEmail | null {
  const labels = m.labelIds ?? [];
  if (!labels.includes("INBOX") && !labels.includes("SPAM")) return null;
  if (labels.includes("SENT") || labels.includes("DRAFT") || labels.includes("TRASH")) return null;
  const headers = m.payload?.headers ?? [];
  const h = (n: string) => headers.find((x) => x.name.toLowerCase() === n)?.value ?? "";
  const from = parseFrom(h("from"));
  const { text, attachments } = bodyOf(m.payload);
  const auto = h("auto-submitted").trim().toLowerCase();
  return {
    id: m.id,
    receivedAt: new Date(Number(m.internalDate)),
    address: from.address,
    name: from.name,
    verified: senderVerified(headers, from.address),
    subject: h("subject").replace(/\s+/g, " ").trim().slice(0, 300),
    body: text.slice(0, MAX_BODY),
    truncated: text.length > MAX_BODY,
    attachments,
    inSpam: labels.includes("SPAM"),
    automated: (auto !== "" && auto !== "no") || !!h("list-id") || !!h("list-unsubscribe") || /^\s*(bulk|list|junk)\s*$/i.test(h("precedence")),
  };
}

const CERTS = "https://www.googleapis.com/oauth2/v3/certs";
type Jwk = JsonWebKey & { kid?: string };

/** Checks the token Google puts on each push: its signature, that it was made for this app's address,
 *  and that it came from the one service account the owner set up. */
export function pushVerifier(expected: { audience: string; account: string }, now: () => number = Date.now) {
  let keys: Jwk[] = [];
  let fetchedAt = -Infinity;
  const load = async () => {
    const res = await fetch(CERTS);
    if (!res.ok) throw new Error(`google certs status ${res.status}`);
    keys = ((await res.json()) as { keys?: Jwk[] }).keys ?? [];
    fetchedAt = now();
  };
  const part = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Record<string, unknown>;

  return async (authorization: string | null): Promise<boolean> => {
    const [h, p, s, extra] = (authorization?.match(/^Bearer ([\w.-]{20,4000})$/)?.[1] ?? "").split(".");
    if (!h || !p || !s || extra !== undefined) return false;
    let head: Record<string, unknown>, claims: Record<string, unknown>;
    try {
      head = part(h);
      claims = part(p);
    } catch {
      return false;
    }
    if (head?.alg !== "RS256" || typeof head.kid !== "string") return false;
    const t = now() / 1000;
    if (claims?.aud !== expected.audience || claims.email !== expected.account || claims.email_verified !== true) return false;
    if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") return false;
    if (typeof claims.exp !== "number" || claims.exp < t || typeof claims.iat !== "number" || claims.iat > t + 300) return false;
    const age = now() - fetchedAt;
    // Google rotates its keys. A key we have not seen allows one refresh a minute, not one per request.
    if (age > 3_600_000 || (age > 60_000 && !keys.some((k) => k.kid === head.kid))) await load();
    const jwk = keys.find((k) => k.kid === head.kid);
    if (!jwk) return false;
    return verify("RSA-SHA256", Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url"));
  };
}

const need = (env: Env, name: string) => {
  const v = env[name];
  if (!v) throw new Error(`${name} is required when GMAIL_CLIENT_ID is set`);
  return v;
};

export function gmailInbox(env: Env): Inbox {
  const client = { client_id: need(env, "GMAIL_CLIENT_ID"), client_secret: need(env, "GMAIL_CLIENT_SECRET") };
  const topicName = need(env, "GMAIL_TOPIC");
  const verifyPush = pushVerifier({ audience: `${need(env, "APP_URL").replace(/\/+$/, "")}/api/inbox/gmail`, account: need(env, "GMAIL_PUSH_ACCOUNT") });
  const cache = new Map<string, { access: string; until: number }>();

  const tokens = async (body: Record<string, string>) => {
    const res = await fetch(TOKEN_URL, { method: "POST", body: new URLSearchParams({ ...client, ...body }) });
    const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
    if (!res.ok || !data.access_token) throw new Error(`google token status ${res.status}`);
    return data as typeof data & { access_token: string };
  };
  const access = async (token: string) => {
    const hit = cache.get(token);
    if (hit && hit.until > Date.now()) return hit.access;
    const t = await tokens({ grant_type: "refresh_token", refresh_token: token });
    cache.clear();
    cache.set(token, { access: t.access_token, until: Date.now() + ((t.expires_in ?? 3600) - 300) * 1000 });
    return t.access_token;
  };
  // The path is logged on failure, never the response: it could hold mail.
  const call = async <T>(bearer: string, path: string, init: RequestInit = {}): Promise<{ status: number; data: T }> => {
    const res = await fetch(`${API}/${path}`, { ...init, headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" } });
    if (!res.ok && res.status !== 404) throw new Error(`gmail ${path.split(/[/?]/)[0]} status ${res.status}`);
    return { status: res.status, data: (res.status === 404 ? {} : await res.json()) as T };
  };
  const place = async (bearer: string) => {
    const { data } = await call<{ emailAddress?: string; historyId?: string }>(bearer, "profile");
    if (!data.emailAddress || !data.historyId) throw new Error("gmail profile malformed");
    return { address: data.emailAddress.toLowerCase(), cursor: data.historyId };
  };

  return {
    kind: "live",
    verifyPush,
    authUrl: ({ state, challenge, redirect }) =>
      `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: client.client_id, redirect_uri: redirect, response_type: "code", scope: SCOPE,
        access_type: "offline", prompt: "consent", state, code_challenge: challenge, code_challenge_method: "S256",
      })}`,
    async connect({ code, verifier, redirect }) {
      const t = await tokens({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirect });
      if (!t.refresh_token || !t.scope?.split(" ").includes(SCOPE)) throw new Error("read access was not granted");
      return { token: t.refresh_token, address: (await place(t.access_token)).address };
    },
    async watch(token) {
      const { data } = await call<{ historyId?: string; expiration?: string }>(await access(token), "watch", {
        method: "POST",
        body: JSON.stringify({ topicName, labelIds: ["INBOX", "SPAM"], labelFilterBehavior: "INCLUDE" }),
      });
      if (!data.historyId || !data.expiration) throw new Error("gmail watch malformed");
      return { cursor: data.historyId, until: new Date(Number(data.expiration)) };
    },
    async changes(token, cursor) {
      type Page = { history?: { id: string; messagesAdded?: { message: { id: string } }[] }[]; historyId?: string; nextPageToken?: string };
      const bearer = await access(token);
      let data: Page;
      let pageToken = "";
      // A page can be empty and still have more after it, so an empty page is never taken for the end.
      do {
        const q = new URLSearchParams({ startHistoryId: cursor, historyTypes: "messageAdded", maxResults: "500", ...(pageToken ? { pageToken } : {}) });
        const page = await call<Page>(bearer, `history?${q}`);
        if (page.status === 404) throw new CursorExpired("gmail history expired");
        data = page.data;
        pageToken = data.nextPageToken ?? "";
      } while (pageToken && !data.history?.length);
      const records = data.history ?? [];
      // With more to come, stop at the last record read here and continue from it.
      const more = !!data.nextPageToken && records.length > 0;
      const next = more ? records[records.length - 1].id : data.historyId;
      if (!next) throw new Error("gmail history malformed");
      return { ids: [...new Set(records.flatMap((r) => (r.messagesAdded ?? []).map((m) => m.message.id)))], cursor: next, more };
    },
    async since(token, after) {
      const bearer = await access(token);
      // The place is read before the list, so an email that lands in between is seen twice, not never.
      const { cursor } = await place(bearer);
      const ids: string[] = [];
      let page = "";
      do {
        const q = new URLSearchParams({ q: `after:${Math.floor(after.getTime() / 1000)} -in:sent -in:drafts -in:trash`, includeSpamTrash: "true", maxResults: "100", ...(page ? { pageToken: page } : {}) });
        const { data } = await call<{ messages?: { id: string }[]; nextPageToken?: string }>(bearer, `messages?${q}`);
        ids.push(...(data.messages ?? []).map((m) => m.id));
        page = data.nextPageToken ?? "";
      } while (page && ids.length < MAX_BACKLOG);
      // Gmail lists the newest first. Reading those and moving on beats failing on the same backlog forever.
      if (page) console.error(`inbox catch-up: read the newest ${ids.length} emails, older ones were skipped`);
      return { ids, cursor };
    },
    async get(token, id) {
      const { status, data } = await call<GmailMessage>(await access(token), `messages/${encodeURIComponent(id)}?format=full`);
      return status === 404 ? null : readMessage(data);
    },
    async disconnect(token) {
      // Revoking the token also ends the watch's use: a push with no connected mailbox is ignored.
      const res = await fetch("https://oauth2.googleapis.com/revoke", { method: "POST", body: new URLSearchParams({ token }) });
      cache.clear();
      // Already gone, because the owner removed Mike in their Google account: that is what was asked for.
      if (res.status === 400 && ((await res.json().catch(() => ({}))) as { error?: string }).error === "invalid_token") return;
      if (!res.ok) throw new Error(`google revoke status ${res.status}`);
    },
    link: (address, id) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(address)}#all/${encodeURIComponent(id)}`,
  };
}
