const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const net = require('net');

// CONFIG
const TEST_PORT = 3001;
const TARGET_URL = `http://localhost:${TEST_PORT}`;
const PROJECT_ROOT = path.join(__dirname, '..');

const COLORS = {
    reset: "\x1b[0m",
    red: "\x1b[31m",
    green: "\x1b[32m",
    yellow: "\x1b[33m",
    cyan: "\x1b[36m",
    magenta: "\x1b[35m"
};

function log(msg, color = COLORS.reset) {
    console.log(`${color}${msg}${COLORS.reset}`);
}

function divider(title) {
    console.log('\n' + '='.repeat(60));
    console.log(`${COLORS.cyan}🚀 SECTION: ${title}${COLORS.reset}`);
    console.log('='.repeat(60));
}

function checkPortFree(port) {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.listen(port, () => {
            server.close(() => resolve(true));
        });
        server.on('error', () => resolve(false));
    });
}

async function runCommand(command, args, cwd) {
    return new Promise((resolve, reject) => {
        const childEnv = { ...process.env };
        if (childEnv.NO_COLOR) delete childEnv.FORCE_COLOR;
        else childEnv.FORCE_COLOR = 'true';
        if (command !== 'node' && command !== 'npm') {
            reject(new Error(`Unsupported test command: ${command}`));
            return;
        }
        const npmCliPath = process.env.npm_execpath;
        if (command === 'npm' && !npmCliPath) {
            reject(new Error('npm_execpath is unavailable; run this suite through npm.'));
            return;
        }
        let childArgs = command === 'npm' ? [npmCliPath, ...args] : args;
        if (command === 'node' && args[0] === 'scripts/test-precision.mjs') {
            childArgs = ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...childArgs];
        }
        const proc = spawn(process.execPath, childArgs, {
            cwd: cwd || PROJECT_ROOT,
            stdio: 'inherit',
            shell: false,
            env: childEnv
        });
        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Command failed with code ${code}`));
        });
    });
}

async function waitForServer(url, timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
            if (res.status === 200) return true;
        } catch {
            await new Promise(r => setTimeout(r, 1000));
        }
    }
    return false;
}

async function main() {
    log(`\n🔒 STARTING STRICT COMPREHENSIVE TEST SUITE`, COLORS.magenta);
    log(`Target Port: ${TEST_PORT}`, COLORS.yellow);

    // 1. STATIC CODE ANALYSIS
    divider('Static Code Analysis');
    try {
        await runCommand('node', ['scripts/audit_code_quality.js']);
    } catch (e) {
        // Warning only for code quality for now, or strict? User asked for strict.
        // But let's allow "warnings" from audit_code_quality pass, only fail on errors.
        // The script itself exits 1 on error, 0 on warning/pass.
        log('❌ Code Quality check failed. Please fix critical issues.', COLORS.red);
        process.exit(1);
    }
    log('✅ Code Quality Approved', COLORS.green);

    // 2. UNIT / LOGIC TESTS
    divider('Unit & Logic Tests');
    try {
        await runCommand('node', ['scripts/audit_logic_test.js']);
        await runCommand('node', ['scripts/test-precision.mjs']);
    } catch (e) {
        log('❌ Logic Tests Failed.', COLORS.red);
        process.exit(1);
    }
    log('✅ All Logic Tests Passed', COLORS.green);

    // 3. BUILD TEST (Production Build)
    divider('Production Build Test');
    try {
        log('Running "npm run build"... this may take a moment.');
        // Use npm run build to respect flags like --webpack declared in package.json
        await runCommand('npm', ['run', 'build']);
    } catch (e) {
        log('❌ Build Failed.', COLORS.red);
        process.exit(1);
    }
    log('✅ Build Successful', COLORS.green);

    // 4. E2E INTEGRATION TEST (With Production Server)
    divider('E2E Integration Test (Production Mode)');

    // Check if port is free
    const isFree = await checkPortFree(TEST_PORT);
    if (!isFree) {
        log(`❌ Port ${TEST_PORT} is in use. Cannot start test server.`, COLORS.red);
        process.exit(1);
    }

    log(`Starting Production Server on port ${TEST_PORT}...`);
    const nextCliPath = path.join(PROJECT_ROOT, 'node_modules', 'next', 'dist', 'bin', 'next');
    const testAdminPrivateKey = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' }
    }).privateKey;
    // Supply disposable credentials so the production-mode readiness smoke check
    // does not depend on developers' private Firebase service-account secrets.
    const testServerEnv = {
        ...process.env,
        FIREBASE_CLIENT_EMAIL: 'strict-test@portsyncro.invalid',
        FIREBASE_PRIVATE_KEY: testAdminPrivateKey,
        ENCRYPTION_KEY: 'a'.repeat(64)
    };
    const serverProc = spawn(process.execPath, [nextCliPath, 'start', '-p', TEST_PORT.toString()], {
        cwd: PROJECT_ROOT,
        stdio: ['ignore', 'ignore', 'inherit'],
        shell: false,
        env: testServerEnv
    });

    let serverStarted = false;
    let integrationFailure = null;
    try {
        // Wait for health check
        serverStarted = await waitForServer(`${TARGET_URL}/api/health`);
        if (!serverStarted) throw new Error('Server failed to start in time');

        log('✅ Test Server Running', COLORS.green);

        // Run Integration Script
        log('Running integration_test.js...');
        const integrationEnv = { ...process.env, PORT: TEST_PORT.toString() };
        if (integrationEnv.NO_COLOR) delete integrationEnv.FORCE_COLOR;
        else integrationEnv.FORCE_COLOR = 'true';
        const testResult = spawnSync('node', ['scripts/integration_test.js'], {
            cwd: PROJECT_ROOT,
            stdio: 'inherit',
            env: integrationEnv
        });

        if (testResult.status !== 0) {
            throw new Error('Integration tests failed');
        }

        log('✅ Integration Tests Passed', COLORS.green);

    } catch (e) {
        log(`❌ E2E Testing Failed: ${e.message}`, COLORS.red);
        integrationFailure = e;
    } finally {
        log('Stopping Test Server...');
        if (serverProc && serverProc.exitCode === null) {
            await new Promise((resolve) => {
                const timeout = setTimeout(() => {
                    if (serverProc.exitCode === null) serverProc.kill('SIGKILL');
                    resolve();
                }, 5000);
                serverProc.once('exit', () => {
                    clearTimeout(timeout);
                    resolve();
                });
                serverProc.kill();
            });
        }
    }

    if (integrationFailure) process.exit(1);

    divider('Final Verification');
    log('🎉 CONGRATULATIONS! The system has passed the STRICT COMPREHENSIVE SUITE.', COLORS.green);
    log('1. Code Quality: Verified', COLORS.green);
    log('2. Business Logic: Verified', COLORS.green);
    log('3. Build Process: Verified', COLORS.green);
    log('4. Production Runtime: Verified', COLORS.green);
    log('5. API & Security: Verified', COLORS.green);
    console.log('\n');
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
