// `npm run check:rules`: the web kit's Cloudflare build runs this before lint, types and the build.
// This app wasn't made from a kit template, so the kit's own rules don't apply; it checks the few that matter here.
import { readFileSync, existsSync } from "node:fs";

const problems = [];
const worker = readFileSync("worker.ts", "utf8");
if (!/checkRequest\(/.test(worker)) problems.push("worker.ts must check every request with checkRequest (auth/gate.ts).");
const access = existsSync("agent/access.json") ? JSON.parse(readFileSync("agent/access.json", "utf8")) : null;
if (!access || !Array.isArray(access.paths) || !access.paths.includes("/")) problems.push('agent/access.json must protect "/".');
const wrangler = readFileSync("wrangler.jsonc", "utf8");
if (/AUTH_CENTER_KEY|DATABASE_URL\s*"\s*:/.test(wrangler)) problems.push("wrangler.jsonc must not contain secrets.");

if (problems.length) {
  console.error(problems.map((p) => `✘ ${p}`).join("\n"));
  process.exit(1);
}
console.log("✔ rules");
