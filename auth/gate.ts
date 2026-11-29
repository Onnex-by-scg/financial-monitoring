// Who may use the dashboard, checked in worker.ts before any request reaches the Next.js app.
// - Login: Cloudflare Access (company login) sits in front of the Worker and adds a signed token to every request
//   (header cf-access-jwt-assertion). It is verified here, never trusted blindly.
// - Permission: the company's Auth Center decides whether that person may use this app, and with what role.
//   People register once in Auth Center; its admins approve them and give them a role here.
// The Worker gets these settings (Settings → Variables and Secrets), never from a file:
//   ACCESS_TEAM_DOMAIN  e.g. "scg.cloudflareaccess.com"     ACCESS_AUD  the Access application's audience tag
//   AUTH_CENTER_URL     e.g. "https://auth-center.example.workers.dev"
//   AUTH_CENTER_APP     this app's code in Auth Center ("financial-monitoring")
//   AUTH_CENTER_KEY     secret: HMAC-SHA256(AUTH_CENTER_SECRET, "app:" + AUTH_CENTER_APP), as hex
// Without them nobody gets in (fail closed). `pnpm dev` runs Next.js without this Worker, so local work is unaffected.
//
// Roles:  viewer  sees the dashboards and settings
//         editor  + Refresh / Pull now
//         admin   + changes settings (companies, NetSuite, credentials, sync schedule)

export type Role = "admin" | "editor" | "viewer";
export type User = { email: string; name: string; role: Role };

type Env = Record<string, unknown>;
type Answer = { registered: boolean; status: "pending" | "approved" | "rejected" | null; name: string | null; role: Role | null };

const ROLES: readonly Role[] = ["viewer", "editor", "admin"];
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

// ---------- Cloudflare Access token ----------

let keyCache: { team: string; at: number; keys: Map<string, CryptoKey> } | undefined;

async function signingKey(team: string, kid: string): Promise<CryptoKey | null> {
  const age = keyCache && keyCache.team === team ? Date.now() - keyCache.at : Infinity;
  // Refresh hourly, or when an unknown key appears (Cloudflare rotates keys), at most once a minute.
  if (age > 3_600_000 || (!keyCache?.keys.has(kid) && age > 60_000)) {
    const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
    if (!res.ok) return keyCache?.keys.get(kid) ?? null;
    const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
    const keys = new Map<string, CryptoKey>();
    for (const jwk of body.keys ?? []) {
      if (jwk.kid && jwk.kty === "RSA") {
        keys.set(jwk.kid, await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
      }
    }
    keyCache = { team, at: Date.now(), keys };
  }
  return keyCache?.keys.get(kid) ?? null;
}

function base64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const json = (s: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(base64url(s)));

/** The verified email in the Access token, or null if it's missing, forged, expired or for another app. */
async function verifiedEmail(token: string, env: Env): Promise<string | null> {
  const team = str(env.ACCESS_TEAM_DOMAIN);
  const aud = str(env.ACCESS_AUD);
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team) || !/^[a-f0-9]{32,128}$/.test(aud)) return null;
  const [head, body, signature, ...extra] = token.split(".");
  if (!head || !body || !signature || extra.length) return null;
  try {
    const header = json(head);
    if (header.alg !== "RS256" || typeof header.kid !== "string") return null;
    const key = await signingKey(team, header.kid);
    if (!key) return null;
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64url(signature), new TextEncoder().encode(`${head}.${body}`));
    if (!valid) return null;
    const c = json(body);
    const now = Date.now() / 1000;
    const audiences = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (!audiences.includes(aud) || c.iss !== `https://${team}`) return null;
    if (typeof c.exp !== "number" || c.exp <= now || (typeof c.nbf === "number" && c.nbf > now + 60)) return null;
    if (typeof c.email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(c.email)) return null;
    return c.email.toLowerCase();
  } catch {
    return null;
  }
}

// ---------- Auth Center ----------

type Center = { url: string; app: string; key: string };

const CENTER_RULES = {
  AUTH_CENTER_URL: /^https:\/\/[a-z0-9.-]+(:\d+)?$/i,
  AUTH_CENTER_APP: /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/,
  AUTH_CENTER_KEY: /^[a-f0-9]{64}$/i,
} as const;

/** Which Auth Center settings are missing or malformed (names only, never values), for the "not set up" page. */
function centerProblems(env: Env): string[] {
  return Object.entries(CENTER_RULES).flatMap(([name, rule]) => {
    const raw = env[name];
    const value = str(raw).replace(/\/+$/, "");
    if (raw === undefined) return [`${name} missing`];
    if (typeof raw !== "string") return [`${name} is not text (${typeof raw})`];
    return rule.test(value) ? [] : [`${name} malformed (${value.length} characters)`];
  });
}

function centerSettings(env: Env): Center | null {
  if (centerProblems(env).length) return null;
  return { url: str(env.AUTH_CENTER_URL).replace(/\/+$/, ""), app: str(env.AUTH_CENTER_APP), key: str(env.AUTH_CENTER_KEY).toLowerCase() };
}

// Answers are kept for a short while per Worker instance, so the dashboard's progress polling doesn't ask every time.
const answers = new Map<string, { at: number; answer: Answer }>();
const KEEP_MS = 30_000;

async function askAuthCenter(center: Center, email: string, appUrl: string): Promise<Answer> {
  const hit = answers.get(email);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.answer;
  const res = await fetch(`${center.url}/api/check`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${center.key}` },
    body: JSON.stringify({ app: center.app, email, url: appUrl }),
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Auth Center answered ${res.status}`);
  const a = (await res.json()) as Partial<Answer>;
  if (typeof a.registered !== "boolean") throw new Error("Auth Center answered in an unexpected format");
  const answer: Answer = {
    registered: a.registered,
    status: a.status === "pending" || a.status === "approved" || a.status === "rejected" ? a.status : null,
    name: typeof a.name === "string" ? a.name.slice(0, 120) : null,
    role: ROLES.find((r) => r === a.role) ?? null,
  };
  if (answers.size > 500) answers.clear();
  answers.set(email, { at: Date.now(), answer });
  return answer;
}

// ---------- What each role may do ----------

/** The lowest role a request needs. */
function neededRole(method: string, path: string): Role {
  const read = method === "GET" || method === "HEAD";
  if (path === "/api/sync" && !read) return "editor"; // Refresh / Pull now
  if (path.startsWith("/api/settings/netsuite/resolve")) return "admin"; // calls NetSuite while setting up
  if (path.startsWith("/api/settings") && !read) return "admin";
  return "viewer";
}

const rank = (r: Role) => ROLES.indexOf(r);

// ---------- Pages shown instead of the app ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(status: number, title: string, text: string, link?: { href: string; label: string }): Response {
  const button = link ? `<p><a class="btn" href="${esc(link.href)}">${esc(link.label)}</a></p>` : "";
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;max-width:440px;margin:16px}
h1{font-size:20px;margin:0 0 8px}p{color:#475569;line-height:1.5}
.btn{display:inline-block;background:#0f172a;color:#fff;padding:8px 16px;border-radius:8px;text-decoration:none;font-weight:600}
small a{color:#64748b}</style></head><body><main><h1>${esc(title)}</h1><p>${esc(text)}</p>${button}
<p><small><a href="/cdn-cgi/access/logout">Sign out</a></small></p></main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

function refuse(req: Request, status: number, title: string, text: string, link?: { href: string; label: string }): Response {
  const path = new URL(req.url).pathname;
  if (path.startsWith("/api/") || path.startsWith("/_next/")) {
    return Response.json({ error: text, code: "forbidden" }, { status, headers: { "cache-control": "no-store" } });
  }
  return page(status, title, text, link);
}

// ---------- The gate ----------

/** The signed-in, approved person allowed to make this request, or the Response to send instead. */
export async function checkRequest(req: Request, env: Env): Promise<User | Response> {
  const url = new URL(req.url);
  const center = centerSettings(env);
  if (!center) {
    const problems = centerProblems(env).join("; ");
    console.error(`[auth] Auth Center settings: ${problems}`);
    return refuse(req, 503, "Sign-in is not set up", `This dashboard isn't connected to the company login and Auth Center yet. Ask the platform team. (${problems})`);
  }

  const token = req.headers.get("cf-access-jwt-assertion");
  const email = token ? await verifiedEmail(token, env) : null;
  if (!email) return refuse(req, 401, "Please sign in", "Sign in with your company account to open this dashboard.", { href: url.pathname, label: "Sign in" });

  const register = { href: `${center.url}/account?app=${encodeURIComponent(center.app)}`, label: "Open Auth Center" };
  let answer: Answer;
  try {
    answer = await askAuthCenter(center, email, url.origin);
  } catch (e) {
    console.error("[auth] Auth Center check failed:", e);
    return refuse(req, 503, "Can't check access right now", "Auth Center couldn't be reached. Please try again in a minute.");
  }
  if (!answer.registered) return refuse(req, 403, "Register to get access", `You're signed in as ${email}, but not registered yet. Register once in Auth Center; an admin will give you access to this dashboard.`, register);
  if (answer.status === "pending") return refuse(req, 403, "Waiting for approval", "Your registration is waiting for an Auth Center admin to approve it.", register);
  if (answer.status !== "approved") return refuse(req, 403, "No access", "Your registration wasn't approved. Ask an Auth Center admin if you think this is a mistake.", register);
  if (!answer.role) return refuse(req, 403, "No access to this dashboard yet", "You're approved in Auth Center, but haven't been given access to the financial dashboard. Ask an Auth Center admin.", register);

  const needed = neededRole(req.method, url.pathname);
  if (rank(answer.role) < rank(needed)) {
    return refuse(req, 403, "Not allowed", needed === "admin" ? "Only admins can change settings." : "Only editors and admins can refresh data.");
  }
  return { email, name: answer.name ?? email.split("@")[0] ?? email, role: answer.role };
}

/** GET /api/me: who is signed in, for the header. Answered by the Worker itself. */
export function meResponse(user: User, env: Env): Response {
  const center = centerSettings(env);
  return Response.json(
    { ...user, authCenter: center ? `${center.url}/account?app=${encodeURIComponent(center.app)}` : null, signOut: "/cdn-cgi/access/logout" },
    { headers: { "cache-control": "no-store" } },
  );
}
