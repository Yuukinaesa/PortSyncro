// lib/authContext.js
import { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { auth, db } from './firebase';
import { onAuthStateChanged, signOut } from 'firebase/auth';
import { doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import { useRouter } from 'next/router';
import { secureLogger } from './security';
import {
  SESSION_ABSOLUTE_LIFETIME_MS,
  SESSION_IDLE_TIMEOUT_MS,
  SESSION_ROTATION_INTERVAL_MS,
  IDLE_ACTIVITY_THROTTLE_MS,
  SESSION_STORAGE_NAME,
  LOGOUT_TOMBSTONE_NAME
} from './sessionPolicy';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Helper function to clean undefined values and forbidden prototype keys from objects
const cleanUndefinedValues = (obj) => {
  if (obj === null || obj === undefined) return null;
  if (typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    return obj.map(item => cleanUndefinedValues(item)).filter(item => item !== null);
  }

  const cleaned = {};
  for (const [key, value] of Object.entries(obj)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    if (value !== undefined) {
      cleaned[key] = cleanUndefinedValues(value);
    }
  }
  return cleaned;
};

const safeReadSession = () => {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(SESSION_STORAGE_NAME);
  } catch {
    return null;
  }
};

const safeWriteSession = (payload) => {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SESSION_STORAGE_NAME, JSON.stringify(payload));
  } catch {
    /* ignore storage restrictions in private browsing */
  }
};

const safeRemoveSession = () => {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(SESSION_STORAGE_NAME);
  } catch {
    /* ignore storage restrictions */
  }
};

const safeReadLogoutTombstone = () => {
  try {
    if (typeof window === 'undefined') return false;
    return (
      window.sessionStorage?.getItem(LOGOUT_TOMBSTONE_NAME) === '1' ||
      window.localStorage?.getItem(LOGOUT_TOMBSTONE_NAME) === '1'
    );
  } catch {
    return false;
  }
};

const safeSetLogoutTombstone = () => {
  try {
    if (typeof window === 'undefined') return;
    window.sessionStorage?.setItem(LOGOUT_TOMBSTONE_NAME, '1');
    window.localStorage?.setItem(LOGOUT_TOMBSTONE_NAME, '1');
  } catch {
    /* ignore storage restrictions */
  }
};

const safeClearLogoutTombstone = () => {
  try {
    if (typeof window === 'undefined') return;
    window.sessionStorage?.removeItem(LOGOUT_TOMBSTONE_NAME);
    window.localStorage?.removeItem(LOGOUT_TOMBSTONE_NAME);
  } catch {
    /* ignore storage restrictions */
  }
};

// Generate a unique session ID securely using Web/Global CSPRNG (no CJS require in client bundles)
const generateSessionId = () => {
  if (typeof globalThis !== 'undefined' && globalThis.crypto) {
    if (typeof globalThis.crypto.getRandomValues === 'function') {
      const array = new Uint8Array(16);
      globalThis.crypto.getRandomValues(array);
      const randomHex = Array.from(array).map(b => b.toString(16).padStart(2, '0')).join('');
      return `${Date.now()}_${randomHex}`;
    }
    if (typeof globalThis.crypto.randomUUID === 'function') {
      return `${Date.now()}_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
    }
  }
  throw new Error('Cryptographically secure random generator unavailable');
};

// Buat context
const AuthContext = createContext();

// Provider component
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [sessionExpiredReason, setSessionExpiredReason] = useState(null);
  const router = useRouter();
  const rotationPromiseRef = useRef(null);
  const lastActivityFlushRef = useRef(0);
  const authSeqRef = useRef(0);
  const isSigningOutRef = useRef(false);
  const inFlightSyncRef = useRef(null);

  const callSessionEndpoint = useCallback(async (action, currentUser = null, preFetchedToken = null) => {
    if (typeof window === 'undefined') return null;
    try {
      const headers = {
        'Content-Type': 'application/json',
        'X-Requested-With': 'PortSyncro'
      };
      const token = preFetchedToken || (currentUser ? await currentUser.getIdToken() : null);
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const res = await fetch('/api/auth/session', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ action })
      });
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      secureLogger.warn('[AuthSession] Server session request skipped:', err?.message || err);
      return null;
    }
  }, []);

  const rotateServerSession = useCallback(async (currentUser) => {
    if (!currentUser || typeof window === 'undefined') return null;
    if (rotationPromiseRef.current) {
      return rotationPromiseRef.current;
    }
    const promise = (async () => {
      try {
        const res = await callSessionEndpoint('refresh', currentUser);
        if (res?.ok && res.data?.lastActiveAt) {
          const raw = safeReadSession();
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              if (parsed && parsed.userId === currentUser.uid) {
                safeWriteSession({
                  ...parsed,
                  lastRotatedAt: Date.now()
                });
              }
            } catch { /* ignore */ }
          }
        }
        return res;
      } finally {
        rotationPromiseRef.current = null;
      }
    })();
    rotationPromiseRef.current = promise;
    return promise;
  }, [callSessionEndpoint]);

  const beginSignOutCleanup = useCallback(({ expired = false, reason = null } = {}) => {
    authSeqRef.current += 1;
    inFlightSyncRef.current = null;
    isSigningOutRef.current = true;
    safeSetLogoutTombstone();
    safeRemoveSession();
    setSessionExpired(expired);
    setSessionExpiredReason(expired ? (reason || 'expired') : null);
    setUser(null);
    setLoading(false);
  }, []);

  const forceSessionSignOut = useCallback(async (reason, currentUser = null) => {
    beginSignOutCleanup({ expired: true, reason: reason || 'expired' });
    try {
      await Promise.allSettled([
        signOut(auth),
        callSessionEndpoint('logout', currentUser)
      ]);
    } finally {
      isSigningOutRef.current = false;
    }
    await router.replace('/login');
  }, [beginSignOutCleanup, callSessionEndpoint, router]);

  // Check session validity (7-day absolute lifetime, 12h idle timeout, HttpOnly cookie sync & revoke-all)
  const checkSessionValidity = useCallback(async (currentUser, { forceFreshLogin = false } = {}) => {
    if (!currentUser || !db) return false;
    if (isSigningOutRef.current || safeReadLogoutTombstone()) return false;

    try {
      const now = Date.now();
      let session = null;
      const localSession = forceFreshLogin ? null : safeReadSession();
      if (localSession) {
        try {
          const parsed = JSON.parse(localSession);
          if (parsed && typeof parsed.loginTime === 'number' && Number.isFinite(parsed.loginTime)) {
            session = parsed;
          } else {
            safeRemoveSession();
          }
        } catch {
          safeRemoveSession();
        }
      }

      if (!forceFreshLogin && session && session.userId === currentUser.uid) {
        const sessionAge = now - session.loginTime;
        const lastAct = Number.isFinite(session.lastActivityAt) ? session.lastActivityAt : session.loginTime;
        const idleDuration = now - lastAct;

        // 1. Absolute lifetime cap (7 days)
        if (sessionAge > SESSION_ABSOLUTE_LIFETIME_MS) {
          secureLogger.log('Session expired after 7-day absolute lifetime, logging out');
          setSessionExpired(true);
          setSessionExpiredReason('absolute');
          await callSessionEndpoint('logout', currentUser);
          return false;
        }

        // 2. Inactivity / idle timeout (OWASP ASVS 5.0 V7.3)
        if (idleDuration > SESSION_IDLE_TIMEOUT_MS) {
          secureLogger.log('Session expired due to inactivity timeout, logging out');
          setSessionExpired(true);
          setSessionExpiredReason('idle');
          await callSessionEndpoint('logout', currentUser);
          return false;
        }

        // 3. Firestore revoke-all check
        const userDocRef = doc(db, 'users', currentUser.uid);
        const userDoc = await getDoc(userDocRef);

        if (userDoc.exists()) {
          const userData = userDoc.data();
          const invalidatedBefore = userData.sessionsInvalidatedAt;

          if (invalidatedBefore && session.loginTime < new Date(invalidatedBefore).getTime()) {
            secureLogger.log('Session invalidated by logoutAllSessions');
            setSessionExpired(true);
            setSessionExpiredReason('revoked');
            await callSessionEndpoint('logout', currentUser);
            return false;
          }
        }

        // 4. Synchronize and rotate server HttpOnly; Secure; SameSite=Strict refresh cookie
        try {
          const statusRes = await fetch('/api/auth/session', {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store'
          });
          if (statusRes.ok) {
            const statusData = await statusRes.json();
            if (!statusData.authenticated) {
              const reason = statusData.reason;
              if (reason === 'ABSOLUTE_EXPIRED' || reason === 'IDLE_EXPIRED' || reason === 'SESSION_REVOKED' || reason === 'TOKEN_REUSE_DETECTED') {
                setSessionExpired(true);
                setSessionExpiredReason(reason.toLowerCase());
                return false;
              }
              await callSessionEndpoint('login', currentUser);
              safeWriteSession({ ...session, lastRotatedAt: now });
            } else if ((now - (session.lastRotatedAt || 0)) >= SESSION_ROTATION_INTERVAL_MS) {
              const rotRes = await rotateServerSession(currentUser);
              if (rotRes && rotRes.status === 401) {
                setSessionExpired(true);
                setSessionExpiredReason(rotRes.data?.error?.toLowerCase() || 'revoked');
                return false;
              }
            }
          }
        } catch {
          /* tolerate transient offline reload without locking out valid user */
        }

        setSessionExpired(false);
        setSessionExpiredReason(null);
      } else {
        // New login or switched account
        const newSession = {
          sessionId: generateSessionId(),
          loginTime: now,
          lastActivityAt: now,
          lastRotatedAt: now,
          userId: currentUser.uid
        };
        safeWriteSession(newSession);
        setSessionExpired(false);
        setSessionExpiredReason(null);

        const userDocRef = doc(db, 'users', currentUser.uid);
        await updateDoc(userDocRef, {
          lastLoginAt: new Date(now).toISOString(),
          lastSessionId: newSession.sessionId
        }).catch(async () => {
          await setDoc(userDocRef, {
            email: currentUser.email,
            lastLoginAt: new Date(now).toISOString(),
            lastSessionId: newSession.sessionId,
            createdAt: new Date(now).toISOString()
          }, { merge: true });
        });

        const loginCookieRes = await callSessionEndpoint('login', currentUser);
        if (loginCookieRes && loginCookieRes.status === 401 && loginCookieRes.data?.error === 'SESSION_REVOKED') {
          setSessionExpired(true);
          setSessionExpiredReason('revoked');
          return false;
        }
      }

      return true;
    } catch (error) {
      secureLogger.error('Error checking session validity:', error);
      return true;
    }
  }, [callSessionEndpoint, rotateServerSession]);

  const syncAuthenticatedUser = useCallback(async (currentUser, { forceFreshLogin = false } = {}) => {
    if (!currentUser) {
      setUser(null);
      setLoading(false);
      return false;
    }

    if (isSigningOutRef.current || safeReadLogoutTombstone()) {
      safeRemoveSession();
      await signOut(auth).catch(() => {});
      setUser(null);
      setLoading(false);
      return false;
    }

    if (!forceFreshLogin && inFlightSyncRef.current && inFlightSyncRef.current.uid === currentUser.uid) {
      return inFlightSyncRef.current.promise;
    }

    const seq = ++authSeqRef.current;
    setLoading(true);

    const runSync = (async () => {
      const isValid = await checkSessionValidity(currentUser, { forceFreshLogin });
      if (seq !== authSeqRef.current || isSigningOutRef.current || safeReadLogoutTombstone()) {
        return false;
      }

      if (!isValid) {
        safeSetLogoutTombstone();
        await signOut(auth).catch(() => {});
        safeRemoveSession();
        setUser(null);
        setLoading(false);
        return false;
      }

      setUser(currentUser);
      setLoading(false);
      return true;
    })();

    const tracker = { uid: currentUser.uid, promise: runSync };
    inFlightSyncRef.current = tracker;
    try {
      return await runSync;
    } finally {
      if (inFlightSyncRef.current === tracker) {
        inFlightSyncRef.current = null;
      }
    }
  }, [checkSessionValidity]);

  const prepareExplicitLogin = useCallback(() => {
    authSeqRef.current += 1;
    inFlightSyncRef.current = null;
    isSigningOutRef.current = false;
    safeClearLogoutTombstone();
    safeRemoveSession();
    setSessionExpired(false);
    setSessionExpiredReason(null);
  }, []);

  const completeExplicitLogin = useCallback(async (firebaseUser) => {
    prepareExplicitLogin();
    return await syncAuthenticatedUser(firebaseUser, { forceFreshLogin: true });
  }, [prepareExplicitLogin, syncAuthenticatedUser]);

  // Effect untuk memantau status autentikasi
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (currentUser) => {
      if (currentUser) {
        if (isSigningOutRef.current || safeReadLogoutTombstone()) {
          safeRemoveSession();
          await signOut(auth).catch(() => {});
          setUser(null);
          setLoading(false);
          return;
        }
        await syncAuthenticatedUser(currentUser);
      } else {
        setUser(null);
        setLoading(false);
      }
    });

    const timeoutId = setTimeout(() => {
      setLoading(currentLoading => {
        if (currentLoading) {
          secureLogger.log("Auth loading timed out - forcing loading completion");
          return false;
        }
        return currentLoading;
      });
    }, process.env.NODE_ENV === 'production' ? 5000 : 3000);

    return () => {
      unsubscribe();
      clearTimeout(timeoutId);
    };
  }, [syncAuthenticatedUser]);

  // Active Idle Timer, Periodic HttpOnly Refresh Rotation & Multi-Tab Logout Sync
  useEffect(() => {
    if (!user || typeof window === 'undefined') return undefined;

    const recordUserActivity = () => {
      const now = Date.now();
      if ((now - lastActivityFlushRef.current) < IDLE_ACTIVITY_THROTTLE_MS) return;
      lastActivityFlushRef.current = now;

      const raw = safeReadSession();
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.userId === user.uid) {
          const prevAct = parsed.lastActivityAt || parsed.loginTime;
          if ((now - prevAct) <= SESSION_IDLE_TIMEOUT_MS && (now - parsed.loginTime) <= SESSION_ABSOLUTE_LIFETIME_MS) {
            safeWriteSession({ ...parsed, lastActivityAt: now });
          }
        }
      } catch { /* ignore */ }
    };

    const evaluateSessionHealth = async () => {
      const now = Date.now();
      const raw = safeReadSession();
      if (!raw) return;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!parsed || parsed.userId !== user.uid) return;

      if ((now - parsed.loginTime) > SESSION_ABSOLUTE_LIFETIME_MS) {
        await forceSessionSignOut('absolute', user);
        return;
      }
      const lastAct = parsed.lastActivityAt || parsed.loginTime;
      if ((now - lastAct) > SESSION_IDLE_TIMEOUT_MS) {
        await forceSessionSignOut('idle', user);
        return;
      }

      if (
        (typeof document === 'undefined' || document.visibilityState === 'visible') &&
        (now - (parsed.lastRotatedAt || 0)) >= SESSION_ROTATION_INTERVAL_MS
      ) {
        try {
          await user.getIdToken();
        } catch { /* ignore transient network error */ }

        const rotRes = await rotateServerSession(user);
        if (rotRes && rotRes.status === 401) {
          await forceSessionSignOut(rotRes.data?.error?.toLowerCase() || 'revoked', user);
        }
      }
    };

    const handleStorageSync = (e) => {
      if ((e.key === SESSION_STORAGE_NAME && e.newValue === null) || (e.key === LOGOUT_TOMBSTONE_NAME && e.newValue === '1')) {
        authSeqRef.current += 1;
        inFlightSyncRef.current = null;
        isSigningOutRef.current = true;
        setUser(null);
        setLoading(false);
        signOut(auth).catch(() => {}).finally(() => {
          isSigningOutRef.current = false;
        });
        router.replace('/login');
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        evaluateSessionHealth();
      }
    };

    const events = ['mousedown', 'keydown', 'touchstart', 'scroll'];
    events.forEach(ev => window.addEventListener(ev, recordUserActivity, { passive: true }));
    window.addEventListener('focus', evaluateSessionHealth);
    window.addEventListener('storage', handleStorageSync);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    const healthInterval = setInterval(evaluateSessionHealth, 60000);

    return () => {
      events.forEach(ev => window.removeEventListener(ev, recordUserActivity));
      window.removeEventListener('focus', evaluateSessionHealth);
      window.removeEventListener('storage', handleStorageSync);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
      clearInterval(healthInterval);
    };
  }, [user, forceSessionSignOut, rotateServerSession, router]);

  // Fungsi untuk logout (clears client state synchronously, revokes server cookie & Firebase auth)
  const logout = useCallback(async () => {
    beginSignOutCleanup();

    try {
      await Promise.allSettled([
        signOut(auth),
        callSessionEndpoint('logout', null)
      ]);
      await router.replace('/login');
    } catch (error) {
      secureLogger.error("Error signing out:", error);
      await router.replace('/login');
    } finally {
      isSigningOutRef.current = false;
    }
  }, [beginSignOutCleanup, router, callSessionEndpoint]);

  // Fungsi untuk logout all sessions (revoke seketika di server + Firestore + semua perangkat)
  const logoutAllSessions = useCallback(async () => {
    const activeUser = auth.currentUser || user;
    if (!activeUser) return false;

    try {
      const token = await activeUser.getIdToken().catch(() => null);
      const userDocRef = doc(db, 'users', activeUser.uid);
      await updateDoc(userDocRef, {
        sessionsInvalidatedAt: new Date().toISOString()
      });

      beginSignOutCleanup();

      await Promise.allSettled([
        signOut(auth),
        callSessionEndpoint('revoke-all', activeUser, token)
      ]);
      await router.replace('/login');

      secureLogger.log('All sessions logged out successfully');
      return true;
    } catch (error) {
      secureLogger.error("Error logging out all sessions:", error);
      return false;
    } finally {
      isSigningOutRef.current = false;
    }
  }, [user, beginSignOutCleanup, router, callSessionEndpoint]);

  // Fungsi untuk mengambil data portfolio user
  const getUserPortfolio = useCallback(async () => {
    if (!user) return { stocks: [], crypto: [], gold: [], cash: [] };

    try {
      // Referensi ke dokumen user
      const docRef = doc(db, "users", user.uid);
      const docSnap = await getDoc(docRef);

      if (docSnap.exists()) {
        // Dokumen ditemukan, ambil data assets
        const userData = docSnap.data();
        return userData.assets || { stocks: [], crypto: [], gold: [], cash: [] };
      } else {
        // Dokumen tidak ditemukan, buat baru
        await setDoc(docRef, {
          email: user.email,
          createdAt: new Date().toISOString(),
          assets: { stocks: [], crypto: [], gold: [], cash: [] }
        });
        return { stocks: [], crypto: [], gold: [], cash: [] };
      }
    } catch (error) {
      secureLogger.error("Error getting portfolio:", error);
      return { stocks: [], crypto: [], gold: [], cash: [] };
    }
  }, [user]);



  // Fungsi untuk menyimpan data portfolio
  const saveUserPortfolio = useCallback(async (assets) => {
    if (!user) return false;

    // Define docRef outside try block so it's accessible in catch
    const docRef = doc(db, "users", user.uid);

    try {
      // Clean undefined values before saving
      const cleanedAssets = cleanUndefinedValues(assets);

      await updateDoc(docRef, {
        assets: cleanedAssets,
        updatedAt: new Date().toISOString()
      });
      return true;
    } catch (error) {
      secureLogger.error("Error saving portfolio:", error);

      // Jika error karena dokumen belum ada, coba buat baru
      // Check both possible error codes for 'document not found'
      if (error.code === 'not-found' || error.code === 'permission-denied') {
        try {
          const cleanedAssets = cleanUndefinedValues(assets);
          await setDoc(docRef, {
            email: user.email,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            assets: cleanedAssets
          });
          return true;
        } catch (setDocError) {
          secureLogger.error("Error creating new document:", setDocError);
          return false;
        }
      }
      return false;
    }
  }, [user]);

  // Nilai context yang akan disediakan
  const value = {
    user,
    loading,
    logout,
    logoutAllSessions,
    prepareExplicitLogin,
    completeExplicitLogin,
    sessionExpired,
    sessionExpiredReason,
    getUserPortfolio,
    saveUserPortfolio
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// Hook untuk menggunakan context
export function useAuth() {
  return useContext(AuthContext);
}