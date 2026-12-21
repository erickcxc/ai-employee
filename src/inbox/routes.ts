// The inbox's two doors to the outside, as plain functions so they are tested without a server.
// Push: the mailbox provider says "something is new". Its token is checked before anything is read, and
// the notice only says which mailbox to look at; the mail itself is fetched with the owner's grant.
// Connect: the owner signs in to the mailbox provider and comes back with a one-time code. A random
// state and a PKCE verifier, kept in a short-lived cookie, tie the return trip to the same browser.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Actor } from "@/db";
import { connectInbox, isConnected, syncInbox, type InboxCtx } from "./index";

const MAX_NOTICE = 64_000;

export async function handleMailPush(req: Request, ctx: InboxCtx, afterMail: () => void): Promise<Response> {
  const done = (status: number) => new Response(null, { status });
  try {
    if (!(await ctx.providers.inbox.verifyPush(req.headers.get("authorization")))) return done(401);
    const text = await req.text();
    let address: unknown;
    try {
      if (text.length > MAX_NOTICE) throw new Error("too large");
      address = JSON.parse(Buffer.from(JSON.parse(text).message.data, "base64").toString("utf8")).emailAddress;
    } catch {
      return done(204); // Signed but unreadable: sending it again would not help.
    }
    if (typeof address !== "string" || !(await isConnected(ctx, address))) return done(204);
    try {
      await syncInbox(ctx);
    } finally {
      afterMail(); // Email stored earlier is sorted even when this read fails.
    }
    return done(204);
  } catch (e) {
    // The provider sends the notice again, and the saved place has not moved.
    console.error("inbox push failed:", e instanceof Error ? e.message : "unknown");
    return done(500);
  }
}

export const CONNECT_COOKIE = "ae_inbox";
export const CONNECT_MS = 10 * 60_000;
export const callbackUrl = (baseUrl: string) => `${baseUrl}/api/inbox/callback`;

export function startConnect(ctx: InboxCtx, baseUrl: string): { url: string; cookie: string } {
  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { url: ctx.providers.inbox.authUrl({ state, challenge, redirect: callbackUrl(baseUrl) }), cookie: `${state}.${verifier}` };
}

export async function finishConnect(ctx: InboxCtx, actor: Actor, input: { params: URLSearchParams; cookie: string | undefined; baseUrl: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
  const [state, verifier] = (input.cookie ?? "").split(".");
  const got = Buffer.from(input.params.get("state") ?? "");
  const want = Buffer.from(state ?? "");
  if (!verifier || !want.length || got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, reason: "that sign-in expired, try again" };
  const code = input.params.get("code");
  if (!code) return { ok: false, reason: "access was not approved" };
  try {
    return await connectInbox(ctx, actor, { code, verifier, redirect: callbackUrl(input.baseUrl) });
  } catch (e) {
    console.error("inbox connect failed:", e instanceof Error ? e.message : "unknown");
    return { ok: false, reason: "could not connect the mailbox, try again and allow read access" };
  }
}
