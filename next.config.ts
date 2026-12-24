import type { NextConfig } from "next";

// Security headers on every response (SOC 2 CC6.6, CC6.7): no framing, no sniffing, strict referrer,
// HTTPS only, and the microphone allowed for this site alone (Mike's calls).
//
// The content policy keeps scripts, requests, frames and forms on this site. It allows inline scripts,
// which Next.js needs without a nonce on every request, so it is a second wall and not a cure for
// injected markup. A voice call's sound (WebRTC) is outside it. The call is set up through our own
// server, so the voice provider needs no exception here.
const dev = process.env.NODE_ENV === "development";
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");
const headers = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "Permissions-Policy", value: "microphone=(self), camera=(), geolocation=()" },
];

const config: NextConfig = {
  poweredByHeader: false,
  // AGENTS.md is written by hand. Without these, `next dev` edits it on every run.
  agentRules: false,
  experimental: { agentUpgrade: false },
  // The in-process Postgres loads its WASM and the pgvector bundle at runtime; bundling either breaks that.
  serverExternalPackages: ["@electric-sql/pglite", "@electric-sql/pglite-pgvector"],
  async headers() {
    return [{ source: "/:path*", headers }];
  },
};

export default config;
