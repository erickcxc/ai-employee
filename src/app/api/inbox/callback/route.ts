import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { CONNECT_COOKIE, finishConnect } from "@/inbox/routes";
import { context } from "@/server/context";
import { requireActor } from "@/server/session";

// Where the mailbox provider sends the owner back after they approve read access.
export async function GET(request: Request) {
  const actor = await requireActor();
  const ctx = await context();
  const jar = await cookies();
  const cookie = jar.get(CONNECT_COOKIE)?.value;
  jar.delete({ name: CONNECT_COOKIE, path: "/api/inbox" });
  const r = await finishConnect(ctx.inbox, actor, { params: new URL(request.url).searchParams, cookie, baseUrl: ctx.auth.baseUrl });
  redirect(r.ok ? "/today" : `/today?mail=${encodeURIComponent(r.reason)}`);
}
