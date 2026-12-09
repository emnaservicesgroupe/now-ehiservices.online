"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api, loginRequest, logoutRequest, refreshSession } from "./api";

export type Me = {
  id: string; email: string; displayName: string; isOwner: boolean;
  mfa: { required: boolean; enrolled: boolean; passed: boolean };
  grants: Array<{ permission: string; scope: { kind: string; ref: string | null }; expiresAt: string | null }>;
};
type State = { status: "loading" } | { status: "anon" } | { status: "authed"; me: Me };

type Ctx = {
  state: State;
  login: (email: string, password: string, totp?: string) => Promise<Me>;
  logout: () => Promise<void>;
  reloadMe: () => Promise<Me>;
  /** UI affordance only. The server (and PostgreSQL RLS) decide for real; hiding a button is never the control. */
  can: (permission: string) => boolean;
};
const AuthCtx = createContext<Ctx | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<State>({ status: "loading" });

  const loadMe = useCallback(async () => {
    const me = await api<Me>("/api/v1/auth/me");
    setState({ status: "authed", me });
    return me;
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      const s = await refreshSession();
      if (!alive) return;
      if (!s) return setState({ status: "anon" });
      try { await loadMe(); } catch { if (alive) setState({ status: "anon" }); }
    })();
    return () => { alive = false; };
  }, [loadMe]);

  const login = useCallback(async (email: string, password: string, totp?: string) => {
    await loginRequest(email, password, totp);
    return loadMe();
  }, [loadMe]);

  const logout = useCallback(async () => {
    await logoutRequest();
    setState({ status: "anon" });
  }, []);

  const value = useMemo<Ctx>(() => ({
    state, login, logout, reloadMe: loadMe,
    can: (permission) => {
      if (state.status !== "authed") return false;
      const [res] = permission.split(":");
      return state.me.isOwner || state.me.grants.some((g) => g.permission === permission || g.permission === `${res}:*` || g.permission === "*:*");
    },
  }), [state, login, logout, loadMe]);

  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export function useAuth(): Ctx {
  const c = useContext(AuthCtx);
  if (!c) throw new Error("useAuth outside AuthProvider");
  return c;
}
