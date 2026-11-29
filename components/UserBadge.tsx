"use client";

import { useEffect, useState } from "react";

type Me = { email: string; name: string; role: "admin" | "editor" | "viewer"; signOut: string };

/**
 * Who is signed in, with a sign-out link. /api/me is answered by the Cloudflare Worker (auth/gate.ts) after the
 * company login and Auth Center check, so with `pnpm dev` (no Worker) it isn't there and this shows nothing.
 */
export function UserBadge() {
  const [me, setMe] = useState<Me | null>(null);
  useEffect(() => {
    fetch("/api/me", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<Me>) : null))
      .then((m) => setMe(m && typeof m.email === "string" ? m : null))
      .catch(() => setMe(null));
  }, []);
  if (!me) return null;
  return (
    <p className="mt-1 text-right text-[11px] text-slate-500">
      <span title={me.email}>{me.name}</span> · {me.role} ·{" "}
      <a href={me.signOut} className="font-semibold hover:text-slate-900">
        Sign out
      </a>
    </p>
  );
}
