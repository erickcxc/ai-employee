import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { CursorExpired, gmailInbox, htmlToText, MAX_BACKLOG, MAX_BODY, parseFrom, pushVerifier, readMessage, SCOPE, senderVerified, type GmailMessage } from "./gmail";
import { providers } from "./index";

const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const PASS = "mx.google.com; dkim=pass header.i=@mail.example header.s=a header.b=x; spf=pass (google.com: domain of dana@mail.example designates 192.0.2.1 as permitted sender) smtp.mailfrom=dana@mail.example; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=mail.example";
const headers = (auth: string | string[], from = "Dana Cole <dana@mail.example>") => [
  ...[auth].flat().map((value) => ({ name: "Authentication-Results", value })),
  { name: "From", value: from },
];

describe("who really sent it", () => {
  test("a sender counts as verified only on Google's own DMARC pass for the From domain", () => {
    expect(senderVerified(headers(PASS), "dana@mail.example")).toBe(true);
    expect(senderVerified(headers(PASS.replace("smtp.mailfrom=dana@", 'smtp.mailfrom="dana cole"@')), "dana@mail.example")).toBe(true);
    expect(senderVerified(headers(PASS.replace("dmarc=pass", "dmarc=fail")), "dana@mail.example")).toBe(false);
    expect(senderVerified(headers(PASS), "dana@other.example")).toBe(false);
    expect(senderVerified(headers("mx.google.com; spf=pass smtp.mailfrom=dana@mail.example"), "dana@mail.example")).toBe(false);
    expect(senderVerified([], "dana@mail.example")).toBe(false);
  });

  test("a forged result is not believed: another server's, a second header, or words hidden in quotes and comments", () => {
    const fail = PASS.replace("dmarc=pass", "dmarc=fail");
    for (const auth of [
      PASS.replace("mx.google.com", "mx.evil.example"),
      [fail, PASS],
      `mx.google.com; spf=pass smtp.mailfrom="x; dmarc=pass header.from=mail.example"@evil.example; dmarc=fail header.from=mail.example`,
      `mx.google.com; spf=fail (domain of x; dmarc=pass header.from=mail.example); dmarc=fail header.from=mail.example`,
      `mx.google.com; dmarc=pass header.from=mail.example; dmarc=fail header.from=mail.example`,
      `mx.google.com; spf=pass ((nested; dmarc=pass header.from=mail.example); dmarc=none header.from=mail.example`,
      `mx.google.com; spf=fail (x (y); dmarc=pass header.from=mail.example`, // a comment that never closes
      "mx.google.com; dmarc=passable header.from=mail.example",
    ]) expect(senderVerified(headers(auth), "dana@mail.example")).toBe(false);
    expect(senderVerified([...headers(PASS), { name: "From", value: "sam@brightwater.example" }], "dana@mail.example")).toBe(false);
  });

  test("the address is the one in the last brackets, whatever the display name claims", () => {
    expect(parseFrom('"sam@brightwater.example" <x@evil.example>')).toEqual({ address: "x@evil.example", name: "sam@brightwater.example" });
    expect(parseFrom("Dana@Mail.Example")).toEqual({ address: "dana@mail.example", name: "" });
    for (const bad of ["", "nobody", "a@b.example, c@d.example", "<a@b@c>", "<a b@c.example>"]) expect(parseFrom(bad).address).toBe("");
  });
});

const message = (over: Partial<GmailMessage> = {}, payload: Partial<NonNullable<GmailMessage["payload"]>> = {}, extra: { name: string; value: string }[] = []): GmailMessage => ({
  id: "m1", internalDate: "1763303400000", labelIds: ["INBOX", "UNREAD"],
  payload: { mimeType: "text/plain", body: { data: b64("Do you work on water heaters?") }, headers: [...headers(PASS), { name: "Subject", value: "Water\r\n heater" }, ...extra], ...payload },
  ...over,
});

describe("reading an email", () => {
  test("gives the plain shape the app stores", () => {
    expect(readMessage(message())).toEqual({
      id: "m1", receivedAt: new Date(1763303400000), address: "dana@mail.example", name: "Dana Cole", verified: true, subject: "Water heater",
      body: "Do you work on water heaters?", truncated: false, attachments: 0, inSpam: false, automated: false,
    });
  });

  test("mail that is not incoming is ignored; mail filed as spam is read and marked", () => {
    for (const labelIds of [["SENT"], ["INBOX", "SENT"], ["DRAFT"], ["TRASH", "INBOX"], []]) expect(readMessage(message({ labelIds }))).toBeNull();
    expect(readMessage(message({ labelIds: ["SPAM"] }))?.inSpam).toBe(true);
  });

  test("attachments are counted, never read; a long email is cut and says so", () => {
    const parts = [
      { mimeType: "text/plain", body: { data: b64("See attached.") } },
      { mimeType: "text/plain", filename: "notes.txt", body: { data: b64("secret attachment text") } },
      { mimeType: "application/pdf", filename: "quote.pdf", body: { attachmentId: "a1" } },
    ];
    const m = readMessage(message({}, { mimeType: "multipart/mixed", body: {}, parts }))!;
    expect([m.body, m.attachments]).toEqual(["See attached.", 2]);
    const long = readMessage(message({}, { body: { data: b64("a".repeat(MAX_BODY + 1)) } }))!;
    expect([long.body.length, long.truncated]).toEqual([MAX_BODY, true]);
  });

  test("an attachment with no name is still an attachment: it never stands in for the email", () => {
    const html = { mimeType: "text/html", body: { data: b64("<p>see attached</p>") } };
    const text = { mimeType: "text/plain", body: { data: b64("someone else's words") } };
    for (const part of [
      { ...text, headers: [{ name: "Content-Disposition", value: "Attachment" }] },
      { mimeType: "message/rfc822", parts: [text] },
      { mimeType: "text/plain", body: { attachmentId: "a1" } },
    ]) expect(readMessage({ id: "m", internalDate: "0", labelIds: ["INBOX"], payload: { mimeType: "multipart/mixed", parts: [html, part] } })).toMatchObject({ body: "see attached", attachments: 1 });
  });

  test("a less-than sign in the text is kept, with the words after it", () => {
    expect(htmlToText("<p>Is the price < 100 dollars?</p><p>Call me</p>").split("\n").filter(Boolean)).toEqual(["Is the price < 100 dollars?", "Call me"]);
    expect(htmlToText("if a < b then call me tomorrow")).toBe("if a < b then call me tomorrow");
  });

  test("a letter that grows when lowercased does not shift the tags after it", () => {
    expect(htmlToText("\u0130zmir <STYLE>p{color:red}</STYLE><B>caf\u00e9</B>")).toBe("\u0130zmir caf\u00e9");
  });

  test("falls back to the HTML when there is no plain text, or it is blank", () => {
    const html = { mimeType: "text/html", body: { data: b64("<style>p{color:red}</style><p>Hi&nbsp;there,</p><p>is it 5 &lt; 6?</p><script>alert(1)</script>") } };
    for (const parts of [[html], [{ mimeType: "text/plain", body: { data: b64(" \r\n ") } }, html]])
      expect(readMessage(message({}, { mimeType: "multipart/alternative", body: {}, parts }))!.body).toBe("Hi there,\n\nis it 5 < 6?");
  });

  test("a mailing list, a web form or an auto-reply is marked as sent by a machine", () => {
    for (const h of [{ name: "List-Unsubscribe", value: "<https://x.example>" }, { name: "Auto-Submitted", value: "auto-replied" }, { name: "Precedence", value: "bulk" }]) expect(readMessage(message({}, {}, [h]))!.automated).toBe(true);
    expect(readMessage(message({}, {}, [{ name: "Auto-Submitted", value: "no" }]))!.automated).toBe(false);
  });

  test("broken or hostile HTML is read in one quick pass", () => {
    const start = performance.now();
    for (const bad of ["<".repeat(400_000), "<!--".repeat(100_000), "<script>".repeat(50_000), "<p".repeat(200_000), "&#".repeat(200_000)]) htmlToText(bad);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(htmlToText("a &#0; &#xD800; &#x1F600; &bogus; <b")).toBe("a     \u{1F600} &bogus; ");
  });
});

describe("the push token", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const NOW = 1_763_303_400_000;
  const expected = { audience: "https://app.example/api/inbox/gmail", account: "push@project.example" };
  const good = { aud: expected.audience, email: expected.account, email_verified: true, iss: "https://accounts.google.com", iat: NOW / 1000 - 10, exp: NOW / 1000 + 3000 };
  const token = (claims: object = {}, head: object = {}, key = privateKey) => {
    const body = `${b64(JSON.stringify({ alg: "RS256", kid: "k1", ...head }))}.${b64(JSON.stringify({ ...good, ...claims }))}`;
    return `Bearer ${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
  };
  let loads = 0;
  const certs = () => {
    loads = 0;
    globalThis.fetch = (async () => { loads++; return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1" }] }); }) as unknown as typeof fetch;
  };

  test("accepts Google's token for this app from the one expected account", async () => {
    certs();
    expect(await pushVerifier(expected, () => NOW)(token())).toBe(true);
  });

  test("refuses a wrong key, audience, account, issuer, algorithm or time, and anything malformed", async () => {
    certs();
    const check = pushVerifier(expected, () => NOW);
    for (const t of [
      token({}, {}, other), token({ aud: "https://other.example" }), token({ email: "someone@else.example" }), token({ email_verified: false }), token({ iss: "https://evil.example" }),
      token({ exp: NOW / 1000 - 1 }), token({ exp: undefined }), token({ iat: NOW / 1000 + 3000 }), token({}, { alg: "none" }), token({}, { alg: "HS256" }), token({}, { kid: "k2" }),
      null, "", "Bearer", "Bearer a.b.c", `Bearer ${b64("null")}xxxxxxxxxx.${b64("null")}xxxxxxxx.sig`, token().replace("Bearer ", "Basic "), `${token()}.x`,
    ]) expect(await check(t)).toBe(false);
  });

  test("unknown keys cannot make the app fetch Google's keys on every request", async () => {
    certs();
    const check = pushVerifier(expected, () => NOW);
    for (let i = 0; i < 20; i++) await check(token({}, { kid: `made-up-${i}` }));
    expect(loads).toBe(1);
  });
});

describe("the Gmail adapter", () => {
  const env = { GMAIL_CLIENT_ID: "id", GMAIL_CLIENT_SECRET: "fake-test-only", GMAIL_TOPIC: "projects/p/topics/t", GMAIL_PUSH_ACCOUNT: "push@project.example", APP_URL: "https://app.example" };
  const route = (answers: Record<string, () => Response>) => {
    const seen: string[] = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      seen.push(`${init?.method ?? "GET"} ${u}`);
      if (u.includes("/token")) return Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600, scope: SCOPE });
      const hit = Object.keys(answers).find((k) => u.includes(k));
      return hit ? answers[hit]() : new Response("{}", { status: 500 });
    }) as typeof fetch;
    return seen;
  };

  test("asks to read email and nothing else", () => {
    // Every parameter, so nothing that widens the grant (include_granted_scopes, for one) can slip in.
    expect(Object.fromEntries(new URL(gmailInbox(env).authUrl({ state: "s", challenge: "c", redirect: "https://app.example/cb" })).searchParams)).toEqual({
      client_id: "id", redirect_uri: "https://app.example/cb", response_type: "code", scope: "https://www.googleapis.com/auth/gmail.readonly",
      access_type: "offline", prompt: "consent", state: "s", code_challenge: "c", code_challenge_method: "S256",
    });
  });

  test("the code is redeemed with the verifier of the browser that started, and a grant that cannot last is refused", async () => {
    let sent = "";
    globalThis.fetch = (async (_url: string, init?: RequestInit) => { sent ||= String(init?.body); return Response.json({ access_token: "a", scope: SCOPE }); }) as unknown as typeof fetch;
    await expect(gmailInbox(env).connect({ code: "c", verifier: "v", redirect: "r" })).rejects.toThrow("read access was not granted");
    expect(new URLSearchParams(sent).get("code_verifier")).toBe("v");
  });

  test("each mailbox is read with its own access, never the one used last", async () => {
    const used: string[] = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/token")) return Response.json({ access_token: `access-${new URLSearchParams(String(init?.body)).get("refresh_token")}`, expires_in: 3600 });
      used.push(String((init?.headers as Record<string, string>).Authorization));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const inbox = gmailInbox(env);
    for (const token of ["one", "two", "two", "one"]) await inbox.get(token, "m");
    expect(used).toEqual(["Bearer access-one", "Bearer access-two", "Bearer access-two", "Bearer access-one"]);
  });

  test("a grant without read access is refused", async () => {
    globalThis.fetch = (async () => Response.json({ access_token: "a", refresh_token: "r", scope: "openid" })) as unknown as typeof fetch;
    await expect(gmailInbox(env).connect({ code: "c", verifier: "v", redirect: "r" })).rejects.toThrow("read access was not granted");
  });

  test("a full page of changes is continued from the last record read, not skipped to the end", async () => {
    route({ "/history": () => Response.json({ historyId: "900", nextPageToken: "n", history: [{ id: "101", messagesAdded: [{ message: { id: "a" } }] }, { id: "102", messagesAdded: [{ message: { id: "b" } }, { message: { id: "a" } }] }] }) });
    expect(await gmailInbox(env).changes("r", "100")).toEqual({ ids: ["a", "b"], cursor: "102", more: true });
  });

  test("an empty page with more after it is not taken for the end", async () => {
    const pages = [{ historyId: "900", nextPageToken: "p2" }, { historyId: "900", history: [{ id: "150", messagesAdded: [{ message: { id: "late" } }] }] }];
    const seen = route({ "/history": () => Response.json(pages.shift()) });
    expect(await gmailInbox(env).changes("r", "100")).toEqual({ ids: ["late"], cursor: "900", more: false });
    expect(seen.at(-1)).toContain("pageToken=p2");
  });

  test("a backlog too large to read in full gives the newest and moves on, never an error that repeats", async () => {
    let n = 0;
    route({ "/profile": () => Response.json({ emailAddress: "o@x.example", historyId: "77" }), "/messages?": () => Response.json({ messages: Array.from({ length: 100 }, () => ({ id: `m${n++}` })), nextPageToken: "more" }) });
    const r = await gmailInbox(env).since("r", new Date(0));
    expect([r.ids.length, r.ids[0], r.cursor]).toEqual([MAX_BACKLOG, "m0", "77"]);
  });

  test("a place too old to continue from is reported as such; other errors never carry mail in the message", async () => {
    route({ "/history": () => new Response("{}", { status: 404 }), "/messages/": () => new Response("private words", { status: 403 }) });
    await expect(gmailInbox(env).changes("r", "1")).rejects.toBeInstanceOf(CursorExpired);
    await expect(gmailInbox(env).get("r", "m1")).rejects.toThrow(/^gmail messages status 403$/);
  });

  test("a deleted email is skipped, and the watch covers the inbox and spam", async () => {
    const bodies: string[] = [];
    route({ "/messages/": () => new Response("{}", { status: 404 }) });
    expect(await gmailInbox(env).get("r", "gone")).toBeNull();
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).includes("/token")) return Response.json({ access_token: "a", expires_in: 3600 });
      bodies.push(String(init?.body));
      return Response.json({ historyId: "5", expiration: "1763900000000" });
    }) as typeof fetch;
    expect(await gmailInbox(env).watch("r")).toEqual({ cursor: "5", until: new Date(1763900000000) });
    expect(JSON.parse(bodies[0]).labelIds).toEqual(["INBOX", "SPAM"]);
  });

  test("disconnecting works when the owner already removed the access, and other failures are reported", async () => {
    const answer = (status: number, error: string) => { globalThis.fetch = (async () => Response.json({ error }, { status })) as unknown as typeof fetch; };
    answer(400, "invalid_token");
    await gmailInbox(env).disconnect("r");
    answer(400, "invalid_request");
    await expect(gmailInbox(env).disconnect("r")).rejects.toThrow("google revoke status 400");
    answer(503, "unavailable");
    await expect(gmailInbox(env).disconnect("r")).rejects.toThrow("google revoke status 503");
  });

  test("live mode without Gmail settings has no mailbox to connect; a half-filled setup fails by name", async () => {
    const off = providers({ PROVIDERS: "live", OPENAI_API_KEY: "test" }).inbox;
    expect(off.kind).toBe("off");
    await expect(off.connect({ code: "c", verifier: "v", redirect: "r" })).rejects.toThrow("not set up");
    expect(() => providers({ PROVIDERS: "live", OPENAI_API_KEY: "test", GMAIL_CLIENT_ID: "id" })).toThrow("GMAIL_CLIENT_SECRET");
  });
});
