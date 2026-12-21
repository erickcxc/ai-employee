import { handleMailPush } from "@/inbox/routes";
import { context } from "@/server/context";

// Gmail's push: something new arrived in the connected mailbox.
export async function POST(request: Request) {
  const ctx = await context();
  return handleMailPush(request, ctx.inbox, ctx.afterMail);
}
