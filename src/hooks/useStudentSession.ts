import { useState, useEffect, useCallback, useRef } from 'react';
import {
  getSessionToken,
  setSessionToken,
  getStoredProfile,
  setStoredProfile,
  getStoredQrToken,
  setStoredQrToken,
  clearSession,
} from '../lib/storage';
import { createStudentSession, destroyStudentSession, normalizeScannedQr } from '../lib/api';
import type { StudentProfile, CreateSessionResponse } from '../types/portal';

export interface UseStudentSessionReturn {
  token: string | null;
  qrToken: string | null;
  profile: StudentProfile | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  isSessionExpired: boolean;
  login: (qrToken: string) => Promise<CreateSessionResponse>;
  logout: () => Promise<void>;
  forceExpire: (reason?: string) => void;
  clearExpiredFlag: () => void;
}

export function useStudentSession(): UseStudentSessionReturn {
  // Boot-time clean initialization & orphan sweep
  const [token, setToken] = useState<string | null>(() => {
    const rawToken = getSessionToken();
    const rawProfile = getStoredProfile();

    // Restore persistent credentials; only discard incomplete stored sign-in data.
    if ((rawToken && !rawProfile) || (!rawToken && rawProfile)) {
      clearSession();
      return null;
    }

    return rawToken;
  });

  const [profile, setProfile] = useState<StudentProfile | null>(() => {
    const rawToken = getSessionToken();
    const rawProfile = getStoredProfile();
    if (!rawToken || !rawProfile) {
      return null;
    }
    return rawProfile;
  });

  // Raw QR credential used at sign-in; kept so the student's personal QR
  // code can be re-displayed on their profile card for future check-ins.
  const [qrToken, setQrToken] = useState<string | null>(() => {
    const rawToken = getSessionToken();
    const rawProfile = getStoredProfile();
    if (!rawToken || !rawProfile) {
      return null;
    }
    return getStoredQrToken();
  });

  const [isLoading, setIsLoading] = useState(false);
  const [isSessionExpired, setIsSessionExpired] = useState(false);

  const isLoggingInRef = useRef<boolean>(false);

  // Only the server or an explicit sign-out can end an otherwise valid saved session.
  const forceExpire = useCallback((_reason?: string) => {
    clearSession();
    setToken(null);
    setProfile(null);
    setQrToken(null);
    setIsSessionExpired(true);
  }, []);

  const clearExpiredFlag = useCallback(() => {
    setIsSessionExpired(false);
  }, []);

  // Authenticate via QR token with in-flight concurrency protection
  const login = useCallback(async (qrToken: string): Promise<CreateSessionResponse> => {
    if (isLoggingInRef.current) {
      return { status: 'server_error', message: 'Authentication already in progress.' };
    }

    isLoggingInRef.current = true;
    setIsLoading(true);
    setIsSessionExpired(false);

    try {
      const res = await createStudentSession(qrToken);

      if (res.status === 'ok' && res.session_token && res.student) {
        const normalizedQr = normalizeScannedQr(qrToken) || qrToken.trim();
        setSessionToken(res.session_token);
        setStoredProfile(res.student);
        setStoredQrToken(normalizedQr);

        setToken(res.session_token);
        setProfile(res.student);
        setQrToken(normalizedQr);
        setIsSessionExpired(false);
      }

      return res;
    } finally {
      isLoggingInRef.current = false;
      setIsLoading(false);
    }
  }, []);

  // Gracefully revoke session and clear credentials on manual sign out
  const logout = useCallback(async () => {
    const activeToken = token || getSessionToken();
    // Clear persistent credentials before waiting for the server, even if the user closes the page immediately.
    clearSession();
    setToken(null);
    setProfile(null);
    setQrToken(null);
    setIsSessionExpired(false);
    if (activeToken) {
      try {
        await destroyStudentSession(activeToken);
      } catch {
        // Local sign-out has already completed, even if remote revocation is offline.
      }
    }
  }, [token]);

  // A sign-out in another tab should take effect here too, without a timer.
  useEffect(() => {
    const restore = () => {
      const savedToken = getSessionToken();
      const savedProfile = getStoredProfile();
      setToken(savedToken && savedProfile ? savedToken : null);
      setProfile(savedToken && savedProfile ? savedProfile : null);
      setQrToken(savedToken && savedProfile ? getStoredQrToken() : null);
      setIsSessionExpired(false);
    };
    window.addEventListener('storage', restore);
    return () => window.removeEventListener('storage', restore);
  }, []);

  return {
    token,
    qrToken,
    profile,
    isAuthenticated: Boolean(token && profile),
    isLoading,
    isSessionExpired,
    login,
    logout,
    forceExpire,
    clearExpiredFlag,
  };
}

