// pages/api/auth/session.js
// Manages HttpOnly; Secure; SameSite=Strict rotated refresh sessions (7d absolute, 12h idle)

import { verifyFirebaseIdToken } from '../../../lib/firebaseAdmin.js';
import {
  issueSessionCookie,
  rotateSessionCookie,
  validateRequestSessionCookie,
  revokeCurrentSession,
  revokeAllUserSessions,
  verifyCookieMutationOrigin,
  clearSessionCookie,
  getRevokedBeforeMs
} from '../../../lib/serverSession.js';
import { SESSION_ABSOLUTE_LIFETIME_MS, SESSION_IDLE_TIMEOUT_MS } from '../../../lib/sessionPolicy.js';
import { getClientIp, RateLimiter } from '../../../lib/security.js';
import { secureLogger } from '../../../lib/securityMonitoring.js';

const sessionLimiter = new RateLimiter(60000, 30);

function extractBearerToken(req) {
  const authHeader = req?.headers?.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.split('Bearer ')[1];
  if (!token || token === 'null' || token === 'undefined') return null;
  return token;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0, private');
  res.setHeader('Pragma', 'no-cache');

  const clientIp = getClientIp(req);
  if (!sessionLimiter.isAllowed(clientIp)) {
    return res.status(429).json({
      error: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many session requests. Please try again shortly.'
    });
  }

  try {
    if (req.method === 'GET') {
      const status = await validateRequestSessionCookie(req, res);
      if (!status.present || !status.valid) {
        return res.status(200).json({
          authenticated: false,
          reason: status.reason || 'NO_SESSION'
        });
      }
      return res.status(200).json({
        authenticated: true,
        expiresAt: status.session.exp,
        lastActiveAt: status.session.lastActiveAt,
        idleTimeoutMs: SESSION_IDLE_TIMEOUT_MS,
        absoluteLifetimeMs: SESSION_ABSOLUTE_LIFETIME_MS
      });
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
    }

    const csrfCheck = verifyCookieMutationOrigin(req);
    if (!csrfCheck.ok) {
      return res.status(403).json({ error: csrfCheck.reason });
    }

    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const action = typeof body.action === 'string' ? body.action.trim() : '';

    if (action === 'login') {
      const bearer = extractBearerToken(req);
      if (!bearer) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Valid access token required' });
      }
      const verified = await verifyFirebaseIdToken(bearer);
      if (!verified?.uid) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Invalid access token' });
      }

      const revokedBeforeMs = await getRevokedBeforeMs(verified.uid, { bypassCache: true });
      if (verified.iatMs && revokedBeforeMs && verified.iatMs < revokedBeforeMs) {
        return res.status(401).json({ error: 'SESSION_REVOKED', message: 'Please sign in again' });
      }

      const issued = await issueSessionCookie(req, res, { uid: verified.uid });
      return res.status(200).json({
        authenticated: true,
        expiresAt: issued.exp,
        lastActiveAt: issued.lastActiveAt,
        idleTimeoutMs: SESSION_IDLE_TIMEOUT_MS,
        absoluteLifetimeMs: SESSION_ABSOLUTE_LIFETIME_MS
      });
    }

    if (action === 'refresh') {
      let expectedUid = null;
      const bearer = extractBearerToken(req);
      if (bearer) {
        const verified = await verifyFirebaseIdToken(bearer);
        if (!verified?.uid) {
          clearSessionCookie(req, res);
          return res.status(401).json({ error: 'UNAUTHORIZED' });
        }
        expectedUid = verified.uid;
      }

      const rotated = await rotateSessionCookie(req, res, { expectedUid });
      if (!rotated.ok) {
        return res.status(rotated.status || 401).json({
          authenticated: false,
          error: rotated.reason
        });
      }

      return res.status(200).json({
        authenticated: true,
        rotated: true,
        gen: rotated.session.gen,
        expiresAt: rotated.session.exp,
        lastActiveAt: rotated.session.lastActiveAt,
        idleTimeoutMs: SESSION_IDLE_TIMEOUT_MS,
        absoluteLifetimeMs: SESSION_ABSOLUTE_LIFETIME_MS
      });
    }

    if (action === 'logout') {
      const bearer = extractBearerToken(req);
      const verified = bearer ? await verifyFirebaseIdToken(bearer) : null;
      await revokeCurrentSession(req, res, verified?.uid || null);
      return res.status(200).json({ ok: true, authenticated: false });
    }

    if (action === 'revoke-all') {
      let targetUid = null;
      const bearer = extractBearerToken(req);
      if (bearer) {
        const verified = await verifyFirebaseIdToken(bearer);
        if (verified?.uid) targetUid = verified.uid;
      }
      if (!targetUid) {
        const cookieStatus = await validateRequestSessionCookie(req, res);
        if (cookieStatus.present && cookieStatus.valid) {
          targetUid = cookieStatus.session.uid;
        }
      }
      if (!targetUid) {
        clearSessionCookie(req, res);
        return res.status(401).json({ error: 'UNAUTHORIZED' });
      }

      const result = await revokeAllUserSessions(targetUid, req, res);
      return res.status(200).json({
        ok: true,
        authenticated: false,
        revokedAt: result.revokedAt
      });
    }

    return res.status(400).json({ error: 'INVALID_ACTION' });
  } catch (error) {
    secureLogger.error('[AuthSession] Error handling session request:', error?.message || error);
    return res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
  }
}
