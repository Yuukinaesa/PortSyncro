// pages/api/health.js
// Minimal readiness probe (omits runtime uptime, version, environment, and config metadata)

export default function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.status(405).json({ error: 'Method Not Allowed' });
        return;
    }

    const criticalEnvVars = [
        'ENCRYPTION_KEY',
        'NEXT_PUBLIC_FIREBASE_API_KEY',
        'NEXT_PUBLIC_FIREBASE_PROJECT_ID'
    ];
    const isHealthy = criticalEnvVars.every(key => Boolean(process.env[key]));
    const statusCode = isHealthy ? 200 : 503;

    if (req.method === 'HEAD') {
        res.status(statusCode).end();
        return;
    }

    res.status(statusCode).json({
        status: isHealthy ? 'healthy' : 'unhealthy'
    });
}
