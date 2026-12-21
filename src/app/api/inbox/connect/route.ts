import { cookies } from "next/headers";
import { CONNECT_COOKIE, CONNECT_MS, startConnect } from "@/inbox/routes";
import { context } from "@/server/context";
import { requireActor } from "@/server/session";

// Sends the owner to their mailbox provider to approve read access. A plain form post, not a server
// action, because the trip leaves the app and comes back as a full page load. Another site cannot post
// it as the owner: the session cookie is SameSite=Lax.
export async function POST() {
  const actor = await requireActor();
  const ctx = await context();
  if (actor.role !== "owner") return new Response(null, { status: 403 });
  const { url, cookie } = startConnect(ctx.inbox, ctx.auth.baseUrl);
  (await cookies()).set(CONNECT_COOKIE, cookie, { httpOnly: true, secure: !ctx.local, sameSite: "lax", path: "/api/inbox", maxAge: CONNECT_MS / 1000 });
  return new Response(null, { status: 303, headers: { Location: url } });
}
