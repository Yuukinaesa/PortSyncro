// lib/sessionPolicy.js
// Shared Session & Token Lifecycle Policy Constants
// References:
// - NIST SP 800-63B-4 (AAL1 max re-authentication 30 days)
// - OWASP ASVS 5.0 V7.3 (Inactivity timeout & absolute session lifetime)
// - Google Workspace default reference: 14 days (PortSyncro enforces stricter 7 days)

export const SESSION_ABSOLUTE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000; // 7 days hard cap
export const SESSION_ABSOLUTE_LIFETIME_SEC = 7 * 24 * 60 * 60; // 604800s
export const SESSION_IDLE_TIMEOUT_MS = 12 * 60 * 60 * 1000; // 12 hours inactivity timeout
export const ACCESS_TOKEN_MAX_AGE_MS = 60 * 60 * 1000; // <= 60 minutes Firebase access JWT
export const SESSION_ROTATION_INTERVAL_MS = 15 * 60 * 1000; // Rotate refresh cookie at most every 15m of activity
export const IDLE_ACTIVITY_THROTTLE_MS = 30 * 1000; // Throttle client activity timestamps to 30s
export const REFRESH_COOKIE_NAME = 'portsyncro_refresh';
export const SESSION_STORAGE_NAME = 'portsyncro_session';
export const LOGOUT_TOMBSTONE_NAME = 'portsyncro_logged_out';
