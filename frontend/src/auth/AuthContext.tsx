import { createContext, ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { apiFetch } from '../api';
import { disconnectSocket } from '../realtime/socket';

export interface AuthUser {
  id: string;
  guestTableId?: string;
  username: string;
  role: 'user' | 'admin';
  canCreateInvites: boolean;
  mustChangePassword: boolean;
  isSuperAdmin: boolean;
}

interface AuthState {
  accessToken: string;
  user: AuthUser;
}

export interface LoginResult {
  user: AuthUser;
  passwordResetRequestCleared: boolean;
}

interface AuthContextValue {
  auth: AuthState | null;
  login: (usernameOrEmail: string, password: string) => Promise<LoginResult>;
  logout: () => void;
  renewAccount: (oldToken: string, token: string) => void;
  startGuest: (session: AuthState) => void;
  endGuest: () => void;
  updateUser: (patch: Partial<AuthUser>) => void;
  markPasswordChanged: () => void;
}

const STORAGE_KEY = 'bloeki_auth';

const GUEST_STORAGE_KEY = `${STORAGE_KEY}:party-guest`;

const AuthContext = createContext<AuthContextValue | null>(null);

function readStoredAuth(): AuthState | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as AuthState) : null;
  } catch {
    return null;
  }
}

function clearStoredAuth() {
  window.localStorage.removeItem(STORAGE_KEY);
  disconnectSocket();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [account, setAuth] = useState<AuthState | null>(() => readStoredAuth());
  const [guest, setGuest] = useState<AuthState | null>(() => {
    try {
      return JSON.parse(window.sessionStorage.getItem(GUEST_STORAGE_KEY) ?? 'null') as AuthState | null;
    } catch {
      return null;
    }
  });
  const { pathname } = useLocation();
  const guestArea = pathname === '/party' || pathname.startsWith('/party/') || pathname.startsWith('/spiel/');
  const auth = (guestArea ? guest : null) ?? account;

  // A stale/invalidated token (see api.ts's 401 handling - e.g. after a dev
  // DB reset, or a token that outlives a deleted/blocked account) should
  // drop the app back to "please log in" everywhere, not leave every page
  // stuck showing whatever error it happened to catch locally.
  useEffect(() => {
    function handleUnauthorized(event: Event) {
      const token = (event as CustomEvent<string>).detail;
      if (guest && token === guest.accessToken) {
        window.sessionStorage.removeItem(GUEST_STORAGE_KEY);
        disconnectSocket();
        setGuest(null);
      } else if (account && token === account.accessToken) {
        clearStoredAuth();
        setAuth(null);
      }
    }
    window.addEventListener('bloeki:unauthorized', handleUnauthorized);
    return () => window.removeEventListener('bloeki:unauthorized', handleUnauthorized);
  }, [account, guest]);

  const value = useMemo<AuthContextValue>(
    () => ({
      auth,
      renewAccount(oldToken, token) {
        if (!account || account.accessToken !== oldToken || readStoredAuth()?.accessToken !== oldToken) return;
        const next = { ...account, accessToken: token };
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        disconnectSocket();
        setAuth(next);
      },
      startGuest(session) {
        window.sessionStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify(session));
        disconnectSocket();
        setGuest(session);
      },
      endGuest() {
        window.sessionStorage.removeItem(GUEST_STORAGE_KEY);
        disconnectSocket();
        setGuest(null);
      },
      async login(usernameOrEmail: string, password: string) {
        const result = await apiFetch<{ accessToken: string; user: AuthUser; passwordResetRequestCleared: boolean }>('/auth/login', {
          method: 'POST',
          body: { usernameOrEmail, password },
        });
        const next: AuthState = { accessToken: result.accessToken, user: result.user };
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
        window.sessionStorage.removeItem(GUEST_STORAGE_KEY);
        disconnectSocket();
        setGuest(null);
        setAuth(next);
        return { user: result.user, passwordResetRequestCleared: result.passwordResetRequestCleared };
      },
      logout() {
        clearStoredAuth();
        setAuth(null);
      },
      markPasswordChanged() {
        setAuth((previous) => {
          if (!previous) return previous;
          const next = { ...previous, user: { ...previous.user, mustChangePassword: false } };
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
          return next;
        });
      },
      updateUser(patch: Partial<AuthUser>) {
        if (auth?.user.guestTableId) {
          const next = { ...auth, user: { ...auth.user, ...patch } };
          window.sessionStorage.setItem(GUEST_STORAGE_KEY, JSON.stringify(next));
          setGuest(next);
          return;
        }
        setAuth((current) => {
          if (!current) return current;
          const next: AuthState = { ...current, user: { ...current.user, ...patch } };
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
          return next;
        });
      },
    }),
    [auth, account],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}
