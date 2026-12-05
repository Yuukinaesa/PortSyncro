// lib/serverSession.js
// Server-side HttpOnly Refresh Token Cookie Rotation, Idle/Absolute Enforcement & Revocation Engine

import crypto from 'crypto';
import { encryptData, decryptData } from './encryption.js';
import { getAdminDb, verifyFirebaseIdToken } from './firebaseAdmin.js';
import { timingSafeCompare, secureLogger } from './security.js';
import { securityMonitor } from './securityMonitoring.js';
import {
  SESSION_ABSOLUTE_LIFETIME_MS,
  SESSION_IDLE_TIMEOUT_MS,
  REFRESH_COOKIE_NAME
} from './sessionPolicy.js';

const MAX_MEMORY_SESSIONS = 5000;
const MAX_REVOKED_UIDS = 5000;
const REVOKE_CACHE_TTL_MS = 15000;

function requiresPersistentSessionStore() {
  return process.env.NODE_ENV === 'production';
}

function getSessionStoreOrThrow() {
  const adminDb = getAdminDb();
  if (!adminDb && requiresPersistentSessionStore()) {
    throw new Error('Persistent session store is unavailable');
  }
  return adminDb;
}

function getStateStore() {
  if (!globalThis.__portsyncroServerSessionState) {
    globalThis.__portsyncroServerSessionState = {
      sessions: new Map(), // sid -> { uid, currentJtiHash, createdAt, expiresAt, lastActiveAt, revoked, gen }
      revokedBeforeByUid: new Map(), // uid -> { revokedBeforeMs, fetchedAt }
      inFlightRotations: new Map() // sid -> Promise
    };
  }
  return globalThis.__portsyncroServerSessionState;
}

function hashTokenId(jti) {
  return crypto.createHash('sha256').update(String(jti)).digest('hex');
}

function encodeCookieValue(encryptedEnvelope) {
  return Buffer.from(JSON.stringify(encryptedEnvelope), 'utf8').toString('base64url');
}

function decodeCookieValue(rawCookie) {
  if (typeof rawCookie !== 'string' || !rawCookie || rawCookie.length > 4096) return null;
  try {
    const json = Buffer.from(rawCookie, 'base64url').toString('utf8');
    const envelope = JSON.parse(json);
    const decrypted = decryptData(envelope);
    if (!decrypted || typeof decrypted !== 'object' || Array.isArray(decrypted)) return null;
    if (
      decrypted.v !== 1 ||
      typeof decrypted.uid !== 'string' || !decrypted.uid ||
      typeof decrypted.sid !== 'string' || !decrypted.sid ||
      typeof decrypted.jti !== 'string' || !decrypted.jti ||
      !Number.isFinite(decrypted.gen) || decrypted.gen < 1 ||
      !Number.isFinite(decrypted.iat) ||
      !Number.isFinite(decrypted.exp) ||
      !Number.isFinite(decrypted.lastActiveAt)
    ) {
      return null;
    }
    return decrypted;
  } catch {
    return null;
  }
}

export function parseRequestCookies(cookieHeader) {
  const cookies = new Map();
  if (typeof cookieHeader !== 'string' || !cookieHeader) return cookies;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const rawKey = pair.slice(0, eqIdx).trim();
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!rawKey || rawKey === '__proto__' || rawKey === 'constructor' || rawKey === 'prototype') continue;
    try {
      cookies.set(decodeURIComponent(rawKey), decodeURIComponent(rawVal));
    } catch {
      cookies.set(rawKey, rawVal);
    }
  }
  return cookies;
}

function isSecureRequest(req) {
  if (process.env.NODE_ENV === 'production') return true;
  const proto = req?.headers?.['x-forwarded-proto'];
  if (typeof proto === 'string' && proto.split(',')[0].trim().toLowerCase() === 'https') return true;
  return Boolean(req?.socket?.encrypted);
}

function serializeRefreshCookie(req, value, maxAgeSeconds) {
  const parts = [
    `${REFRESH_COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`
  ];
  if (isSecureRequest(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function appendSetCookie(res, cookieHeaderValue) {
  if (!res || typeof res.setHeader !== 'function') return;
  const existing = typeof res.getHeader === 'function' ? res.getHeader('Set-Cookie') : undefined;
  if (!existing) {
    res.setHeader('Set-Cookie', cookieHeaderValue);
    return;
  }
  if (Array.isArray(existing)) {
    res.setHeader('Set-Cookie', [...existing, cookieHeaderValue]);
    return;
  }
  res.setHeader('Set-Cookie', [String(existing), cookieHeaderValue]);
}

export function clearSessionCookie(req, res) {
  appendSetCookie(res, serializeRefreshCookie(req, '', 0));
}

export function verifyCookieMutationOrigin(req) {
  const requestedWith = req?.headers?.['x-requested-with'];
  if (requestedWith !== 'PortSyncro') {
    return { ok: false, reason: 'MISSING_CUSTOM_CSRF_HEADER' };
  }

  const fetchSite = req?.headers?.['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite.toLowerCase() === 'cross-site') {
    return { ok: false, reason: 'CROSS_SITE_BLOCKED' };
  }

  const origin = req?.headers?.origin;
  const host = req?.headers?.['x-forwarded-host'] || req?.headers?.host;
  if (typeof origin === 'string' && origin && typeof host === 'string' && host) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const expectedHost = host.split(',')[0].trim().toLowerCase();
      if (originHost !== expectedHost) {
        return { ok: false, reason: 'ORIGIN_MISMATCH' };
      }
    } catch {
      return { ok: false, reason: 'INVALID_ORIGIN' };
    }
  }

  return { ok: true };
}

function setMemorySession(sid, record) {
  const { sessions } = getStateStore();
  if (sessions.has(sid)) {
    sessions.delete(sid);
  }
  while (sessions.size >= MAX_MEMORY_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (oldestKey === undefined) break;
    sessions.delete(oldestKey);
  }
  sessions.set(sid, record);
}

function setMemoryRevokedBefore(uid, revokedBeforeMs) {
  const { revokedBeforeByUid } = getStateStore();
  const prev = revokedBeforeByUid.get(uid)?.revokedBeforeMs || 0;
  const effectiveMs = Math.max(prev, revokedBeforeMs || 0);
  if (revokedBeforeByUid.has(uid)) {
    revokedBeforeByUid.delete(uid);
  }
  while (revokedBeforeByUid.size >= MAX_REVOKED_UIDS) {
    const oldestUid = revokedBeforeByUid.keys().next().value;
    if (oldestUid === undefined) break;
    revokedBeforeByUid.delete(oldestUid);
  }
  revokedBeforeByUid.set(uid, { revokedBeforeMs: effectiveMs, fetchedAt: Date.now() });
  return effectiveMs;
}

export async function getRevokedBeforeMs(uid, { bypassCache = false } = {}) {
  if (!uid) return 0;
  const { revokedBeforeByUid } = getStateStore();
  const cached = revokedBeforeByUid.get(uid);
  if (!bypassCache && cached && (Date.now() - cached.fetchedAt) < REVOKE_CACHE_TTL_MS) {
    return cached.revokedBeforeMs;
  }

  let effectiveMs = cached?.revokedBeforeMs || 0;
  const adminDb = getSessionStoreOrThrow();
  if (adminDb) {
    try {
      const userSnap = await adminDb.collection('users').doc(uid).get();
      if (userSnap.exists) {
        const rawInvalidated = userSnap.data()?.sessionsInvalidatedAt;
        if (rawInvalidated) {
          const parsedMs = new Date(rawInvalidated).getTime();
          if (Number.isFinite(parsedMs) && parsedMs > effectiveMs) {
            effectiveMs = parsedMs;
          }
        }
      }
    } catch (err) {
      secureLogger.warn('[ServerSession] Failed reading user revocation timestamp:', err?.message || err);
      if (requiresPersistentSessionStore()) throw err;
    }
  }

  return setMemoryRevokedBefore(uid, effectiveMs);
}

async function readSessionRecord(sid) {
  const { sessions } = getStateStore();
  const memRecord = sessions.get(sid) || null;
  const adminDb = getSessionStoreOrThrow();
  if (!adminDb) {
    return memRecord;
  }

  try {
    const snap = await adminDb.collection('auth_sessions').doc(sid).get();
    if (snap.exists) {
      const data = snap.data() || {};
      const record = {
        uid: data.uid,
        currentJtiHash: data.currentJtiHash,
        createdAt: data.createdAt,
        expiresAt: data.expiresAt,
        lastActiveAt: data.lastActiveAt,
        revoked: Boolean(data.revoked),
        gen: data.gen || 1,
        _updateTime: snap.updateTime || null
      };
      setMemorySession(sid, record);
      return record;
    }
    return requiresPersistentSessionStore() ? null : memRecord;
  } catch (err) {
    secureLogger.warn('[ServerSession] Failed reading auth_sessions doc:', err?.message || err);
    if (requiresPersistentSessionStore()) throw err;
  }
  return memRecord;
}

async function markSessionRevoked(sid, existingRecord = null) {
  const now = Date.now();
  const { sessions } = getStateStore();
  const current = existingRecord || sessions.get(sid);
  if (current) {
    setMemorySession(sid, { ...current, revoked: true, revokedAt: now });
  } else {
    setMemorySession(sid, { revoked: true, revokedAt: now });
  }

  const adminDb = getSessionStoreOrThrow();
  if (adminDb) {
    try {
      await adminDb.collection('auth_sessions').doc(sid).set({
        ...(current?.uid ? { uid: current.uid } : {}),
        revoked: true,
        revokedAt: now
      }, { merge: true });
    } catch (err) {
      secureLogger.warn('[ServerSession] Failed persisting session revocation:', err?.message || err);
      if (requiresPersistentSessionStore()) throw err;
    }
  }
}

export async function issueSessionCookie(req, res, { uid }) {
  if (!uid) throw new Error('uid required for session issuance');
  const now = Date.now();
  const sid = crypto.randomBytes(16).toString('hex');
  const jti = crypto.randomBytes(32).toString('hex');
  const expiresAt = now + SESSION_ABSOLUTE_LIFETIME_MS;
  const currentJtiHash = hashTokenId(jti);

  const record = {
    uid,
    currentJtiHash,
    createdAt: now,
    expiresAt,
    lastActiveAt: now,
    revoked: false,
    gen: 1
  };
  setMemorySession(sid, record);

  const adminDb = getSessionStoreOrThrow();
  if (adminDb) {
    try {
      await adminDb.collection('auth_sessions').doc(sid).set(record);
    } catch (err) {
      secureLogger.warn('[ServerSession] Failed persisting new auth_sessions doc:', err?.message || err);
      if (requiresPersistentSessionStore()) throw err;
    }
  }

  const payload = {
    v: 1,
    uid,
    sid,
    jti,
    gen: 1,
    iat: now,
    exp: expiresAt,
    lastActiveAt: now
  };
  const encrypted = encryptData(payload);
  if (!encrypted) {
    throw new Error('Failed to encrypt session token');
  }

  const maxAgeSec = Math.floor(SESSION_ABSOLUTE_LIFETIME_MS / 1000);
  appendSetCookie(res, serializeRefreshCookie(req, encodeCookieValue(encrypted), maxAgeSec));

  return {
    uid,
    sid,
    gen: 1,
    iat: now,
    exp: expiresAt,
    lastActiveAt: now
  };
}

function validateTokenTimestampsAndClaims(payload, revokedBeforeMs, now) {
  if (!payload) return { ok: false, reason: 'INVALID_COOKIE' };
  if ((payload.exp - payload.iat) > SESSION_ABSOLUTE_LIFETIME_MS + 1000) {
    return { ok: false, reason: 'INVALID_LIFETIME' };
  }
  if (now > payload.exp) {
    return { ok: false, reason: 'ABSOLUTE_EXPIRED' };
  }
  if ((now - payload.lastActiveAt) > SESSION_IDLE_TIMEOUT_MS) {
    return { ok: false, reason: 'IDLE_EXPIRED' };
  }
  if (revokedBeforeMs && payload.iat < revokedBeforeMs) {
    return { ok: false, reason: 'SESSION_REVOKED' };
  }
  return { ok: true };
}

export async function validateRequestSessionCookie(req, res = null) {
  const cookies = parseRequestCookies(req?.headers?.cookie || '');
  const rawCookie = cookies.get(REFRESH_COOKIE_NAME);
  if (!rawCookie) {
    return { present: false, valid: false };
  }

  const payload = decodeCookieValue(rawCookie);
  if (!payload) {
    if (res) clearSessionCookie(req, res);
    return { present: true, valid: false, reason: 'INVALID_COOKIE' };
  }

  const now = Date.now();
  const revokedBeforeMs = await getRevokedBeforeMs(payload.uid);
  const tsCheck = validateTokenTimestampsAndClaims(payload, revokedBeforeMs, now);
  if (!tsCheck.ok) {
    if (tsCheck.reason === 'ABSOLUTE_EXPIRED' || tsCheck.reason === 'IDLE_EXPIRED') {
      await markSessionRevoked(payload.sid);
    }
    if (res) clearSessionCookie(req, res);
    return { present: true, valid: false, reason: tsCheck.reason };
  }

  const record = await readSessionRecord(payload.sid);
  if (requiresPersistentSessionStore() && !record) {
    if (res) clearSessionCookie(req, res);
    return { present: true, valid: false, reason: 'SESSION_NOT_FOUND' };
  }
  if (record) {
    if (record.revoked || (record.uid && record.uid !== payload.uid)) {
      if (res) clearSessionCookie(req, res);
      return { present: true, valid: false, reason: 'SESSION_REVOKED' };
    }
    if (record.currentJtiHash && !timingSafeCompare(record.currentJtiHash, hashTokenId(payload.jti))) {
      if (res) clearSessionCookie(req, res);
      return { present: true, valid: false, reason: 'TOKEN_REUSE_DETECTED' };
    }
  }

  return {
    present: true,
    valid: true,
    session: {
      uid: payload.uid,
      sid: payload.sid,
      gen: payload.gen,
      iat: payload.iat,
      exp: payload.exp,
      lastActiveAt: payload.lastActiveAt
    }
  };
}

export async function rotateSessionCookie(req, res, { expectedUid = null } = {}) {
  const cookies = parseRequestCookies(req?.headers?.cookie || '');
  const rawCookie = cookies.get(REFRESH_COOKIE_NAME);
  if (!rawCookie) {
    return { ok: false, status: 401, reason: 'NO_SESSION' };
  }

  const payload = decodeCookieValue(rawCookie);
  if (!payload) {
    clearSessionCookie(req, res);
    return { ok: false, status: 401, reason: 'INVALID_COOKIE' };
  }

  if (expectedUid && payload.uid !== expectedUid) {
    clearSessionCookie(req, res);
    return { ok: false, status: 401, reason: 'UID_MISMATCH' };
  }

  const store = getStateStore();
  // Coalesce/serialize simultaneous in-process rotations on same sid cleanly
  const prevLock = store.inFlightRotations.get(payload.sid);
  if (prevLock) {
    await prevLock.catch(() => {});
  }

  const runRotation = async () => {
    const now = Date.now();
    const revokedBeforeMs = await getRevokedBeforeMs(payload.uid, { bypassCache: true });
    const tsCheck = validateTokenTimestampsAndClaims(payload, revokedBeforeMs, now);
    if (!tsCheck.ok) {
      if (tsCheck.reason === 'ABSOLUTE_EXPIRED' || tsCheck.reason === 'IDLE_EXPIRED') {
        await markSessionRevoked(payload.sid);
      }
      clearSessionCookie(req, res);
      return { ok: false, status: 401, reason: tsCheck.reason };
    }

    const record = await readSessionRecord(payload.sid);
    if (requiresPersistentSessionStore() && !record) {
      clearSessionCookie(req, res);
      return { ok: false, status: 401, reason: 'SESSION_NOT_FOUND' };
    }
    if (record) {
      if (record.revoked || (record.uid && record.uid !== payload.uid)) {
        clearSessionCookie(req, res);
        return { ok: false, status: 401, reason: 'SESSION_REVOKED' };
      }
      const incomingHash = hashTokenId(payload.jti);
      if (record.currentJtiHash && !timingSafeCompare(record.currentJtiHash, incomingHash)) {
        await markSessionRevoked(payload.sid, record);
        clearSessionCookie(req, res);
        securityMonitor.recordSuspiciousActivity('REFRESH_TOKEN_REUSE', {
          uid: payload.uid,
          sid: payload.sid
        });
        return { ok: false, status: 401, reason: 'TOKEN_REUSE_DETECTED' };
      }
    }

    const nextJti = crypto.randomBytes(32).toString('hex');
    const nextJtiHash = hashTokenId(nextJti);
    const nextGen = payload.gen + 1;

    const updatedRecord = {
      uid: payload.uid,
      currentJtiHash: nextJtiHash,
      createdAt: payload.iat,
      expiresAt: payload.exp,
      lastActiveAt: now,
      revoked: false,
      gen: nextGen
    };

    const adminDb = getSessionStoreOrThrow();
    if (adminDb) {
      try {
        const docRef = adminDb.collection('auth_sessions').doc(payload.sid);
        if (record?._updateTime) {
          const optResult = await docRef.updateIfUnmodified(updatedRecord, record._updateTime);
          if (!optResult.updated) {
            // Concurrent rotation detected in distributed store -> revoke session family fail-closed
            await markSessionRevoked(payload.sid, record);
            clearSessionCookie(req, res);
            return { ok: false, status: 401, reason: 'TOKEN_REUSE_DETECTED' };
          }
          updatedRecord._updateTime = optResult.updateTime || null;
        } else {
          if (requiresPersistentSessionStore()) {
            clearSessionCookie(req, res);
            return { ok: false, status: 503, reason: 'SESSION_VERSION_UNAVAILABLE' };
          }
          await docRef.set(updatedRecord);
        }
      } catch (err) {
        secureLogger.warn('[ServerSession] Failed updating rotated session doc:', err?.message || err);
        if (requiresPersistentSessionStore()) throw err;
      }
    }

    setMemorySession(payload.sid, updatedRecord);

    const nextPayload = {
      v: 1,
      uid: payload.uid,
      sid: payload.sid,
      jti: nextJti,
      gen: nextGen,
      iat: payload.iat,
      exp: payload.exp, // Strict 7-day absolute cap: never extended on refresh
      lastActiveAt: now
    };
    const encrypted = encryptData(nextPayload);
    if (!encrypted) {
      return { ok: false, status: 500, reason: 'ENCRYPTION_FAILED' };
    }

    const remainingSec = Math.max(1, Math.floor((payload.exp - now) / 1000));
    appendSetCookie(res, serializeRefreshCookie(req, encodeCookieValue(encrypted), remainingSec));

    return {
      ok: true,
      session: {
        uid: payload.uid,
        sid: payload.sid,
        gen: nextGen,
        iat: payload.iat,
        exp: payload.exp,
        lastActiveAt: now
      }
    };
  };

  const promise = runRotation();
  store.inFlightRotations.set(payload.sid, promise);
  try {
    return await promise;
  } finally {
    if (store.inFlightRotations.get(payload.sid) === promise) {
      store.inFlightRotations.delete(payload.sid);
    }
  }
}

export async function revokeCurrentSession(req, res, expectedUid = null) {
  const cookies = parseRequestCookies(req?.headers?.cookie || '');
  const rawCookie = cookies.get(REFRESH_COOKIE_NAME);
  if (rawCookie) {
    const payload = decodeCookieValue(rawCookie);
    if (payload && (!expectedUid || payload.uid === expectedUid)) {
      await markSessionRevoked(payload.sid);
    }
  }
  clearSessionCookie(req, res);
  return { ok: true };
}

export async function revokeAllUserSessions(uid, req, res) {
  const now = Date.now();
  if (uid) {
    setMemoryRevokedBefore(uid, now);
    const { sessions } = getStateStore();
    for (const [sid, record] of sessions.entries()) {
      if (record?.uid === uid) {
        sessions.set(sid, { ...record, revoked: true, revokedAt: now });
      }
    }

    const adminDb = getSessionStoreOrThrow();
    if (adminDb) {
      try {
        await adminDb.collection('users').doc(uid).set({
          sessionsInvalidatedAt: new Date(now).toISOString()
        }, { merge: true });

        const snap = await adminDb.collection('auth_sessions').where('uid', '==', uid).limit(50).get();
        if (snap && !snap.empty && snap.docs.length > 0) {
          const batch = adminDb.batch();
          for (const d of snap.docs) {
            batch.set(d.ref, { revoked: true, revokedAt: now }, { merge: true });
          }
          await batch.commit();
        }
      } catch (err) {
        secureLogger.warn('[ServerSession] Failed revoking Firestore user sessions:', err?.message || err);
        if (requiresPersistentSessionStore()) throw err;
      }
    }
  }

  if (res) {
    clearSessionCookie(req, res);
  }
  return { ok: true, revokedAt: now };
}

/**
 * Full API authentication check:
 * 1) Verifies short-lived Firebase Access JWT (<= 60m)
 * 2) Enforces instant revoke-all timestamp (if iatMs < revokedBeforeMs)
 * 3) When HttpOnly refresh cookie is sent, enforces 7d absolute, 12h idle, non-revoked & uid match
 */
export async function authenticateApiRequest(req, res = null) {
  const authHeader = req?.headers?.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.split('Bearer ')[1];
  if (!token || token === 'null' || token === 'undefined') return null;

  const verifiedUser = await verifyFirebaseIdToken(token);
  if (!verifiedUser?.uid) return null;

  const revokedBeforeMs = await getRevokedBeforeMs(verifiedUser.uid, { bypassCache: true });
  if (verifiedUser.iatMs && revokedBeforeMs && verifiedUser.iatMs < revokedBeforeMs) {
    if (res) clearSessionCookie(req, res);
    return null;
  }

  const cookieStatus = await validateRequestSessionCookie(req, res);
  if (cookieStatus.present) {
    if (!cookieStatus.valid || cookieStatus.session.uid !== verifiedUser.uid) {
      if (res) clearSessionCookie(req, res);
      return null;
    }
  }

  return verifiedUser;
}

export function __resetServerSessionStoreForTests() {
  const store = getStateStore();
  store.sessions.clear();
  store.revokedBeforeByUid.clear();
  store.inFlightRotations.clear();
}
