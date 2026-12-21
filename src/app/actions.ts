"use server";
// Every change the team app makes goes through these actions, as the signed-in person. Next.js checks
// the request's origin on server actions, so another site cannot post them (CSRF).
import { cookies, headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { COOKIE, requestLogin, SESSION_MS, signOut, verifyLogin } from "@/auth";
import { decideDraft } from "@/review/approvals";
import { deleteCustomer, draftFromAsk } from "@/jobs";
import { confirmDecision, rejectDecision } from "@/knowledge/decisions";
import { disconnectInbox } from "@/inbox";
import { markHandled } from "@/inbox/view";
import { context } from "@/server/context";
import { requireActor } from "@/server/session";
import { safeBack } from "@/server/back";

const ip = async () => (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() || "local";

export async function requestLoginAction(form: FormData) {
  const ctx = await context();
  const email = String(form.get("email") ?? "");
  if (!ctx.limitLogins(`login:${await ip()}`)) redirect("/login?error=limit");
  const before = ctx.providers.email.sent.length;
  await requestLogin(ctx.auth, email);
  // Local mode sends no email: open the link straight away instead.
  if (ctx.local) {
    const mail = ctx.providers.email.sent.slice(before).at(-1);
    const link = mail?.text.match(/https?:\/\/\S+/)?.[0];
    if (link) redirect(new URL(link).pathname + new URL(link).search);
  }
  redirect("/login?sent=1");
}

export async function verifyAction(form: FormData) {
  const ctx = await context();
  const cookie = await verifyLogin(ctx.auth, String(form.get("token") ?? ""));
  if (!cookie) redirect("/login?error=expired");
  (await cookies()).set(COOKIE, cookie, { httpOnly: true, secure: !ctx.local, sameSite: "lax", path: "/", maxAge: SESSION_MS / 1000 });
  redirect("/today");
}

export async function signOutAction() {
  const ctx = await context();
  const jar = await cookies();
  await signOut(ctx.auth, jar.get(COOKIE)?.value);
  jar.delete(COOKIE);
  redirect("/login");
}

export async function decideAction(form: FormData) {
  const actor = await requireActor();
  const ctx = await context();
  const id = String(form.get("id") ?? "");
  const action = form.get("action") === "reject" ? "reject" : "approve";
  const edited = form.get("body");
  const original = String(form.get("original") ?? "");
  const body = typeof edited === "string" && edited.trim() && edited.trim() !== original.trim() ? edited : undefined;
  const back = safeBack(form.get("back"));
  const confirm = form.get("confirm") === "yes";
  const r = await decideDraft(ctx.approvals, actor, id, { action, body, confirm });
  revalidatePath("/today");
  revalidatePath("/texts");
  if (r.ok) redirect(back);
  const why = r.reasons.join(", ");
  redirect(`${back}?error=${encodeURIComponent(r.confirm ? `are you sure? Mike noted: ${why}. Tick "send anyway" to send it.` : why)}`);
}

/** The owner saves or rejects a rule Mike heard. A saved rule is what Mike answers from next time. */
export async function decideRuleAction(form: FormData) {
  const actor = await requireActor();
  const ctx = await context();
  const id = String(form.get("id") ?? "");
  const r = form.get("action") === "reject" ? await rejectDecision(ctx.deps.db, actor, id) : await confirmDecision(ctx.deps.db, actor, id, ctx.providers.embedder);
  revalidatePath("/today");
  redirect(r.ok ? "/today" : `/today?error=${encodeURIComponent(r.reason ?? "not saved")}`);
}

/** The owner tells Mike what to text a customer; Mike drafts it against the thread, or says it is not needed. */
export async function askMikeAction(form: FormData) {
  const actor = await requireActor();
  const ctx = await context();
  const id = String(form.get("customerId") ?? "");
  const r = await draftFromAsk({ ...ctx.approvals, now: ctx.deps.now }, actor, { customerId: id, ask: String(form.get("ask") ?? "") });
  revalidatePath("/today");
  revalidatePath(`/texts/${id}`);
  if (r.drafted) redirect(`/texts/${id}`);
  redirect(`/texts/${id}?${r.noMessage ? `note=${encodeURIComponent(r.noMessage)}` : `error=${encodeURIComponent(r.reason ?? "not drafted")}`}`);
}

/** Mike forgets the mailbox and its token. */
export async function disconnectInboxAction() {
  const actor = await requireActor();
  const ctx = await context();
  const r = await disconnectInbox(ctx.inbox, actor);
  revalidatePath("/today");
  const note = !r.ok ? r.reason : r.revoked ? "" : "Mike has forgotten the mailbox, but Google did not confirm. Remove his access in your Google account too.";
  redirect(note ? `/today?mail=${encodeURIComponent(note)}` : "/today");
}

export async function handledAction(form: FormData) {
  const actor = await requireActor();
  const ctx = await context();
  const id = String(form.get("id") ?? "");
  if (/^[0-9a-f-]{36}$/i.test(id)) await markHandled(ctx.deps.db, actor, id, ctx.deps.now());
  revalidatePath("/today");
  redirect("/today");
}

export async function deleteCustomerAction(form: FormData) {
  const actor = await requireActor();
  const ctx = await context();
  const id = String(form.get("customerId") ?? "");
  if (form.get("confirm") !== "yes") redirect(`/texts/${id}?error=${encodeURIComponent("tick the box to confirm")}`);
  const job = { ...ctx.approvals, now: ctx.deps.now };
  const r = await deleteCustomer(job, actor, id);
  revalidatePath("/texts");
  revalidatePath("/today");
  redirect(r.ok ? "/texts" : `/texts/${id}?error=${encodeURIComponent(r.reason)}`);
}
