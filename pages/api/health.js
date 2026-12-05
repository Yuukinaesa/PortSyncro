// pages/api/health.js
// Minimal readiness probe (omits runtime uptime, version, environment, and config metadata)

export default function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.status(405).json({ error: 'Method Not Allowed' });
        return;
    }

    const encryptionKey = process.env.ENCRYPTION_KEY || '';
    const hasValidEncryptionKey =
        encryptionKey.length === 32 ||
        (encryptionKey.length === 64 && /^[0-9a-f]{64}$/i.test(encryptionKey));
    const privateKey = process.env.FIREBASE_PRIVATE_KEY || '';
    const hasFirebaseAdminCredentials = Boolean(
        process.env.FIREBASE_CLIENT_EMAIL &&
        /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey) &&
        /-----END [A-Z ]*PRIVATE KEY-----/.test(privateKey)
    );
    const isHealthy = hasValidEncryptionKey && hasFirebaseAdminCredentials && [
        'NEXT_PUBLIC_FIREBASE_API_KEY',
        'NEXT_PUBLIC_FIREBASE_PROJECT_ID'
    ].every(key => Boolean(process.env[key]));
    const statusCode = isHealthy ? 200 : 503;

    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'HEAD') {
        res.status(statusCode).end();
        return;
    }

    res.status(statusCode).json({
        status: isHealthy ? 'healthy' : 'unhealthy'
    });
}
