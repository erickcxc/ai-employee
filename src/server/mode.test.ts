import { describe, expect, test } from "bun:test";
import { fieldKey } from "@/db/crypto";
import { providers } from "@/providers";
import { openedHere, runMode } from "./mode";

// FAKE, TESTS ONLY: none of these are credentials.
const LIVE = { PROVIDERS: "live", OPENAI_API_KEY: "x", NODE_ENV: "development" };
const local = (env: Record<string, string | undefined>) => runMode(env, providers(env)).local;

describe("run mode", () => {
  test("the setting's older name still works everywhere, and any other word is refused", () => {
    for (const PROVIDERS of ["synthetic", "fake", undefined]) {
      expect(local({ PROVIDERS, NODE_ENV: "development" })).toBe(true);
      expect(local({ PROVIDERS, NODE_ENV: "production" })).toBe(false);
      expect(() => local({ PROVIDERS, DATABASE_URL: "postgres://h/db" })).toThrow("PROVIDERS=live");
      expect(() => fieldKey({ PROVIDERS, DATABASE_URL: "postgres://h/db" })).toThrow("the public dev key never touches a real database");
      expect(providers({ PROVIDERS }).sms.kind).toBe("fake");
      expect(fieldKey({ PROVIDERS })).toEqual(fieldKey({ PROVIDERS: "synthetic" }));
    }
    for (const PROVIDERS of ["Synthetic", "demo", ""]) {
      expect(() => local({ PROVIDERS, NODE_ENV: "development" })).toThrow('PROVIDERS must be "synthetic" or "live"');
      expect(() => fieldKey({ PROVIDERS })).toThrow("FIELD_KEY");
    }
  });

  test("a model key on a developer's machine keeps the sign-in shortcut; anything else real ends it", () => {
    expect(local(LIVE)).toBe(true);
    for (const more of [
      { SMS_LIVE: "1", TWILIO_ACCOUNT_SID: "x", TWILIO_AUTH_TOKEN: "x", TWILIO_FROM_NUMBER: "x" },
      { RESEND_API_KEY: "x", EMAIL_FROM: "x" },
      { GMAIL_CLIENT_ID: "x", GMAIL_CLIENT_SECRET: "x", GMAIL_TOPIC: "x", GMAIL_PUSH_ACCOUNT: "x", APP_URL: "http://localhost:3000" },
      { DATABASE_URL: "postgres://h/db" },
      { NODE_ENV: "production" },
      { NODE_ENV: "staging" },
      { NODE_ENV: undefined },
    ]) expect(local({ ...LIVE, ...more })).toBe(false);
    // A provider added later counts as real, whatever it calls itself, without a change to the rule.
    for (const kind of ["live", "real"]) expect(runMode(LIVE, { ...providers(LIVE), whatsapp: { kind } }).local).toBe(false);
  });

  test("the shortcut only answers a page opened at a localhost address", () => {
    for (const host of ["localhost:3000", "localhost", "127.0.0.1:3000", "[::1]:3000"]) expect(openedHere(host)).toBe(true);
    for (const host of [null, "", "192.168.1.5:3000", "demo.ngrok.app", "localhost.evil.example", "evil.example:3000", "127.0.0.1.evil.example"]) expect(openedHere(host)).toBe(false);
  });

  test("synthetic services against a real database refuse to run, so a deployment never runs with the shortcut or the dev key", () => {
    expect(() => local({ DATABASE_URL: "postgres://h/db" })).toThrow("PROVIDERS=live");
    expect(() => local({ PROVIDERS: "synthetic", DATABASE_URL: "postgres://h/db", NODE_ENV: "production" })).toThrow("PROVIDERS=live");
  });
});
