"use server";
// Every change the team app makes goes through these actions, as the signed-in person. Next.js checks
// the request's origin on server actions, so another site cannot post them (CSRF).
import { cookies, headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { COOKIE, localLink, requestLogin, SESSION_MS, signOut, verifyLogin } from "@/auth";
import { decideDraft } from "@/review/approvals";
import { deleteCustomer, draftFromAsk } from "@/jobs";
import { confirmDecision, rejectDecision } from "@/knowledge/decisions";
import { context } from "@/server/context";
import { requireActor } from "@/server/session";
import { safeBack } from "@/server/back";
import { cancelVisit } from "@/team/customer";
import { openedHere } from "@/server/mode";

const ip = async () => (await headers()).get("x-forwarded-for")?.split(",")[0]?.trim() || "local";

/** An id from a form, or one that matches nothing. */
const uuid = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v) ? v : "00000000-0000-0000-0000-000000000000");

export async function requestLoginAction(form: FormData) {
  const ctx = await context();
  const email = String(form.get("email") ?? "");
  if (!ctx.limitLogins(`login:${await ip()}`)) redirect("/login?error=limit");
  // Local mode sends no email: the link opens straight away instead.
  if (ctx.local) {
    if (!openedHere((await headers()).get("host"))) redirect("/login?error=here");
    redirect((await localLink(ctx.auth, email)) ?? "/login?sent=1");
  }
  if (ctx.providers.email.kind === "off") redirect("/login?error=email");
  await requestLogin(ctx.auth, email);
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
  const asked = form.get("action");
  const action = asked === "reject" || asked === "went_out" || asked === "not_out" ? asked : "approve";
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

/** The owner cancels a visit from the customer's page. The customer is told by a text, not by this. */
export async function cancelVisitAction(form: FormData) {
  const actor = await requireActor();
  const ctx = await context();
  const r = await cancelVisit(ctx.deps.db, actor, { id: uuid(form.get("visitId")), jobId: uuid(form.get("jobId")) }, ctx.deps.now());
  revalidatePath("/today");
  const id = r.ok ? r.customerId : uuid(form.get("customerId"));
  redirect(`/customers/${id}?${r.ok ? "cancelled=1" : `error=${encodeURIComponent(r.reason)}`}`);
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
