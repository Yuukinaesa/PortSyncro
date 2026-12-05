// proxy.js
// Security proxy for PortSyncro

import { NextResponse } from 'next/server';
import { secureLogger } from './lib/security';

function buildCsp(nonce) {
  const isDev = process.env.NODE_ENV === 'development';
  const scriptSrc = isDev
    ? `script-src 'self' 'unsafe-eval' 'unsafe-inline' https://www.gstatic.com https://www.googleapis.com https://apis.google.com https://storage.googleapis.com`
    : `script-src 'self' 'nonce-${nonce}' https://www.gstatic.com https://www.googleapis.com https://apis.google.com https://storage.googleapis.com`;

  return [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: https:",
    "connect-src 'self' https://api.coingecko.com https://pro-api.coingecko.com https://query1.finance.yahoo.com https://query2.finance.yahoo.com https://min-api.cryptocompare.com https://www.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firestore.googleapis.com https://firebase.googleapis.com https://api.exchangerate-api.com https://v6.exchangerate-api.com https://api.fixer.io https://api.currencylayer.com https://api.frankfurter.app https://www.indogold.id https://www.google.com https://*.firebaseio.com https://*.firebase.com wss://*.firebaseio.com wss://*.firebase.com https://fonts.googleapis.com https://fonts.gstatic.com",
    "worker-src 'self' blob:",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "upgrade-insecure-requests"
  ].join('; ');
}

function applySecurityHeaders(response, cspValue = null, { isApi = false } = {}) {
  response.headers.set('X-DNS-Prefetch-Control', 'off');
  response.headers.set('X-Download-Options', 'noopen');
  response.headers.set('X-Permitted-Cross-Domain-Policies', 'none');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  response.headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  if (isApi) {
    response.headers.set('Vary', 'Origin');
  }
  if (cspValue) {
    response.headers.set('Content-Security-Policy', cspValue);
  }
  return response;
}

function isForeignOriginRequest(request) {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() !== host;
  } catch {
    return true;
  }
}

function hasMalformedPathEncoding(rawUrl, pathname) {
  const rawPath = (rawUrl || '').split('?')[0];
  if (/%2f|%5c/i.test(rawPath) || /%2f|%5c/i.test(pathname)) {
    return true;
  }
  try {
    decodeURIComponent(pathname);
    return false;
  } catch {
    return true;
  }
}

// Security proxy function
export function proxy(request) {
  const { pathname } = request.nextUrl;

  // Reject encoded path separators (%2f/%5c) or invalid percent-encoding cleanly with 400 (avoids Vercel 500 router noise)
  if (hasMalformedPathEncoding(request.url, pathname)) {
    const body = pathname.startsWith('/api/')
      ? NextResponse.json({ error: 'Bad Request' }, { status: 400 })
      : new NextResponse('Bad Request', { status: 400 });
    return applySecurityHeaders(body);
  }

  // Log all requests in development
  if (process.env.NODE_ENV !== 'production') {
    secureLogger.log(`[PROXY] ${request.method} ${pathname}`);
  }

  // Protect against common scanner user agents before continuing
  const userAgent = request.headers.get('user-agent') || '';
  const suspiciousPatterns = [
    /sqlmap/i,
    /nikto/i,
    /nmap/i,
    /dirb/i,
    /gobuster/i,
    /wfuzz/i,
    /burp/i,
    /zap/i,
    /w3af/i,
    /acunetix/i,
    /nessus/i,
    /openvas/i
  ];

  if (suspiciousPatterns.some(pattern => pattern.test(userAgent))) {
    secureLogger.warn(`[SECURITY] Suspicious user agent detected: ${userAgent}`);
    return applySecurityHeaders(new NextResponse('Forbidden', { status: 403 }));
  }

  // Block cross-origin CORS preflight probes on private API endpoints
  if (pathname.startsWith('/api/') && request.method === 'OPTIONS' && isForeignOriginRequest(request)) {
    return applySecurityHeaders(
      NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
      null,
      { isApi: true }
    );
  }

  // Generate per-request CSPRNG CSP nonce and forward to SSR Document
  const nonce = btoa(crypto.randomUUID());
  const cspValue = buildCsp(nonce);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', cspValue);

  // Security headers + nonce-enforced CSP (no 'unsafe-inline' in production script-src)
  const response = applySecurityHeaders(
    NextResponse.next({ request: { headers: requestHeaders } }),
    cspValue,
    { isApi: pathname.startsWith('/api/') }
  );

  // API request metadata & dev/prod audit log
  if (pathname.startsWith('/api/')) {
    response.headers.set('X-Request-Timestamp', Date.now().toString());
    if (process.env.NODE_ENV === 'production') {
      secureLogger.log(`[API] ${request.method} ${pathname} - ${userAgent || 'Unknown'}`);
    }
  }

  // NOTE: x-forwarded-for, x-real-ip, etc. are LEGITIMATE headers
  // added by proxies/CDNs like Vercel. DO NOT BLOCK THEM.
  return response;
}

// Configure which paths the proxy should run on
export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public folder
     */
    '/((?!_next/static|_next/image|favicon.ico|public/).*)',
  ],
};
