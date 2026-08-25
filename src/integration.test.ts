// Quota-free black-box integration harness: the fake executable is created only
// under a temporary directory and never touches the production checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX = join(HERE, 'index.js');

interface ResponseData {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
}

interface BridgeHarness {
    root: string;
    port: number;
    marker: string;
    process: ChildProcess;
}

interface IntegrationCase {
    name: string;
    scenario: string;
    run: (harness: BridgeHarness) => Promise<void>;
}

const FAKE_CLAUDE = String.raw `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');

const scenario = process.env.FAKE_CLAUDE_SCENARIO;
const marker = process.env.FAKE_CLAUDE_MARKER;
const emit = (event, callback) => process.stdout.write(JSON.stringify(event) + '\n', callback);
const init = () => emit({
  type: 'system',
  subtype: 'init',
  apiKeySource: 'none',
  tools: [],
  session_id: 'fake-session',
  model: 'fake-model',
});
const quota = (overage = false, status = 'allowed') => emit({
  type: 'rate_limit_event',
  rate_limit_info: { status, isUsingOverage: overage },
});
const assistant = (content, callback) => emit({
  type: 'assistant',
  message: { model: 'fake-model', content },
}, callback);
const result = (extra = {}) => emit({
  type: 'result',
  result: 'fake answer',
  is_error: false,
  usage: { input_tokens: 1, output_tokens: 1 },
  modelUsage: { 'fake-model': { contextWindow: 1000 } },
  ...extra,
});

function residentDescendant() {
  process.on('SIGTERM', () => {});
  const descendant = spawn(process.execPath, [
    '-e',
    "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)",
  ], { stdio: 'ignore' });
  writeFileSync(marker, JSON.stringify({ leaderPid: process.pid, descendantPid: descendant.pid }));
}

if (scenario === 'success-linger') {
  residentDescendant();
  init();
  quota();
  result();
  setTimeout(() => process.exit(0), 20);
} else if (scenario === 'success-warning') {
  init();
  quota(false, 'allowed_warning');
  result();
} else if (scenario === 'hang') {
  residentDescendant();
  init();
  quota();
  setInterval(() => {}, 1000);
} else if (scenario === 'partial-nonzero') {
  init();
  quota();
  assistant([{ type: 'text', text: 'partial before exit' }], () => setTimeout(() => process.exit(7), 20));
} else if (scenario === 'partial-zero-no-result') {
  init();
  quota();
  assistant([{ type: 'text', text: 'partial without terminal result' }], () => setTimeout(() => process.exit(0), 20));
} else if (scenario === 'auth-text-nonzero') {
  init();
  quota();
  assistant([{ type: 'text', text: 'not logged in — please authenticate' }], () => setTimeout(() => process.exit(7), 20));
} else if (scenario === 'auth-stderr-nonzero') {
  init();
  quota();
  process.stderr.write('failed to authenticate: oauth token has expired\n', () => setTimeout(() => process.exit(7), 20));
} else if (scenario === 'delayed-nonzero-after-result') {
  init();
  quota();
  result();
  setTimeout(() => process.exit(7), 120);
} else if (scenario === 'delayed-zero-after-result') {
  init();
  quota();
  result();
  setTimeout(() => process.exit(0), 180);
} else if (scenario === 'missing-quota') {
  init();
  result();
  setTimeout(() => process.exit(0), 20);
} else if (scenario === 'tool-use-allowed') {
  init();
  assistant([{ type: 'tool_use', id: 'call-1', name: 'mcp__client__declared', input: { x: 1 } }]);
  quota();
  setTimeout(() => process.exit(0), 20);
} else if (scenario === 'tool-use-multiple-allowed') {
  init();
  assistant([
    { type: 'tool_use', id: 'call-1', name: 'mcp__client__first', input: { x: 1 } },
    { type: 'tool_use', id: 'call-2', name: 'mcp__client__second', input: { x: 2 } },
  ]);
  quota();
  setTimeout(() => process.exit(0), 20);
} else if (scenario === 'tool-use-missing-quota') {
  init();
  assistant([{ type: 'tool_use', id: 'call-1', name: 'mcp__client__declared', input: {} }]);
  setTimeout(() => process.exit(0), 20);
} else if (scenario === 'tool-use-overage') {
  init();
  assistant([{ type: 'tool_use', id: 'call-1', name: 'mcp__client__declared', input: {} }]);
  quota(true);
  setTimeout(() => process.exit(0), 20);
} else if (scenario === 'native-bash') {
  init();
  assistant([{ type: 'tool_use', id: 'native-1', name: 'Bash', input: { command: 'echo unsafe' } }]);
  quota();
  result();
  setTimeout(() => process.exit(0), 20);
} else if (scenario === 'identity-lost') {
  writeFileSync(marker, JSON.stringify({ leaderPid: process.pid }));
  init();
  quota();
  result();
  setTimeout(() => process.kill(process.ppid, 'SIGKILL'), 20);
  setInterval(() => {}, 1000);
} else if (scenario === 'overage') {
  init();
  quota(true);
  assistant([{ type: 'text', text: 'partial before overage' }]);
  result();
} else if (scenario === 'overage-then-safe') {
  init();
  quota(true);
  quota(false);
  result();
} else if (scenario === 'quota-rejected') {
  init();
  quota(false, 'rejected');
  result();
} else if (scenario === 'partial-terminal') {
  init();
  quota();
  assistant([{ type: 'text', text: 'partial before terminal failure' }]);
  result({ result: 'terminal provider failure', is_error: true, api_error_status: 500 });
} else if (scenario === 'undeclared-tool') {
  init();
  quota();
  assistant([{ type: 'tool_use', id: 'fake-call', name: 'mcp__client__not_declared', input: {} }]);
  setInterval(() => {}, 1000);
} else {
  process.stderr.write('unknown fake scenario\n');
  process.exit(64);
}
`;
function sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await predicate())) {
        if (Date.now() >= deadline)
            throw new Error('timed out waiting for fake bridge state');
        await sleep(20);
    }
}
function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
const CLIENT_TIMEOUT_MS = 5000;
const CONCURRENCY_REQUEST_TIMEOUT_MS = 10000;
class ClientTimeoutError extends Error {
    readonly code = 'ETIMEDOUT';
    constructor(operation: string, timeoutMs: number) {
        super(`${operation} timed out after ${timeoutMs} ms`);
        this.name = 'ClientTimeoutError';
    }
}
async function closeTestServer(server: net.Server): Promise<void> {
    if (!server.listening)
        return;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}
async function freePort(): Promise<number> {
    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
        const server = net.createServer();
        try {
            const port = await new Promise<number>((resolve, reject) => {
                const onListening = () => {
                    const address = server.address();
                    if (!address || typeof address === 'string') {
                        reject(new Error('failed to allocate test port'));
                        return;
                    }
                    resolve(address.port);
                };
                const onError = (error: Error) => {
                    server.removeListener('listening', onListening);
                    reject(error);
                };
                server.once('listening', onListening);
                server.once('error', onError);
                server.listen(0, '127.0.0.1');
            });
            await closeTestServer(server);
            return port;
        }
        catch (error) {
            lastError = error instanceof Error ? error : new Error(String(error));
            try {
                await closeTestServer(server);
            }
            catch {
                // The failed listen is already bounded; the next attempt gets a fresh server.
            }
            if (attempt === 5)
                throw lastError;
        }
    }
    throw lastError ?? new Error('failed to allocate test port');
}
function request(
    port: number,
    body: Record<string, unknown>,
    onRequest?: (req: http.ClientRequest) => void,
    timeoutMs = CLIENT_TIMEOUT_MS,
): Promise<ResponseData> {
    return new Promise<ResponseData>((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            path: '/v1/chat/completions',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
        }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        });
        req.on('error', reject);
        req.setTimeout(timeoutMs, () => req.destroy(new ClientTimeoutError('HTTP request', timeoutMs)));
        onRequest?.(req);
        req.end(JSON.stringify(body));
    });
}
async function health(port: number): Promise<ResponseData> {
    return new Promise<ResponseData>((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/health' }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        });
        req.on('error', reject);
        req.setTimeout(CLIENT_TIMEOUT_MS, () => req.destroy(new ClientTimeoutError('health request', CLIENT_TIMEOUT_MS)));
    });
}
async function startBridge(scenario: string): Promise<BridgeHarness> {
    const root = mkdtempSync(join(tmpdir(), 'claude-max-bridge-integration-'));
    let child: ChildProcess | undefined;
    try {
        const port = await freePort();
        const marker = join(root, 'residency.json');
        const token = join(root, 'oauth-token');
        const fake = join(root, 'fake-claude');
        const config = join(root, 'bridge.config.json5');
        // Preserve the required test-only token shape without checking a
        // credential-looking literal into source.
        writeFileSync(token, ['sk', 'ant', 'oat', 'integration-test-fixture'].join('-'), { mode: 0o600 });
        writeFileSync(fake, FAKE_CLAUDE, { mode: 0o755 });
        writeFileSync(config, JSON.stringify({
            server: { host: '127.0.0.1', port, authToken: false },
            claude: { path: fake },
            auth: { tokenFile: token, clearEnv: [], allowMeteredKey: false },
            toolLoop: {
                owner: 'client',
                builtinTools: [],
                mcpServerName: 'client',
                permissionMode: 'default',
                strictMcpConfig: true,
                settingSources: '',
                injectDiscoveryHint: false,
                injectToolNames: false,
            },
            systemPrompt: { mode: 'append', warnOverChars: 100000 },
            workspace: { cwd: join(root, 'workspace') },
            session: { mode: 'stateless' },
            models: { default: 'fake-model' },
            limits: {
                requestTimeoutMs: 2000,
                maxTurnRawBytes: 100000,
                maxTurnLines: 100,
                maxRequestBodyBytes: 100000,
                maxConcurrentRequests: 2,
            },
            logging: { level: 'error' },
        }));
        child = spawn(process.execPath, [INDEX, '--config', config], {
            cwd: root,
            env: {
                ...process.env,
                FAKE_CLAUDE_SCENARIO: scenario,
                FAKE_CLAUDE_MARKER: marker,
            },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let spawnError: Error | null = null;
        child.once('error', (error) => { spawnError = error; });
        child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
        await waitFor(() => {
            if (spawnError) throw spawnError;
            return child?.exitCode === null && child?.signalCode === null && existsSync(config);
        });
        await waitFor(async () => {
            if (spawnError) throw spawnError;
            try {
                return (await health(port)).status === 200;
            }
            catch {
                if (spawnError) throw spawnError;
                return false;
            }
        });
        return { root, port, marker, process: child };
    }
    catch (error) {
        if (child && child.exitCode === null && child.signalCode === null) {
            try {
                child.kill('SIGKILL');
            }
            catch {
                // The child may have exited between the state check and kill.
            }
            await Promise.race([
                new Promise<void>((resolve) => child?.once('exit', () => resolve())),
                sleep(1000),
            ]);
        }
        rmSync(root, { recursive: true, force: true });
        throw error;
    }
}
async function stopBridge(harness: BridgeHarness): Promise<void> {
    if (harness.process.exitCode === null && harness.process.signalCode === null) {
        harness.process.kill('SIGTERM');
        await Promise.race([
            new Promise<void>((resolve) => harness.process.once('exit', () => resolve())),
            sleep(6000),
        ]);
    }
    if (harness.process.exitCode === null && harness.process.signalCode === null) {
        harness.process.kill('SIGKILL');
        await new Promise<void>((resolve) => harness.process.once('exit', () => resolve()));
    }
    rmSync(harness.root, { recursive: true, force: true });
}
function body(tools?: unknown[]) {
    return {
        model: 'default',
        messages: [{ role: 'user', content: 'hello' }],
        ...(tools ? { tools } : {}),
    };
}
const tests: IntegrationCase[] = [
    {
        name: 'live HTTP success waits for detached subtree teardown and cleans residency',
        scenario: 'success-linger',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 200);
            assert.match(response.body, /fake answer/);
            const pids = JSON.parse(readFileSync(h.marker, 'utf8'));
            await waitFor(() => !pidAlive(pids.leaderPid) && !pidAlive(pids.descendantPid));
        },
    },
    {
        name: 'live HTTP tool_use waits for allowed quota and natural zero close',
        scenario: 'tool-use-allowed',
        run: async (h) => {
            const response = await request(h.port, {
                ...body([{ type: 'function', function: { name: 'declared' } }]),
                stream: true,
            });
            assert.equal(response.status, 200);
            assert.match(response.body, /tool_calls/);
            assert.match(response.body, /declared/);
            assert.match(response.body, /call-1/);
        },
    },
    {
        name: 'live HTTP preserves multiple mapped tool calls and exclusive content',
        scenario: 'tool-use-multiple-allowed',
        run: async (h) => {
            const response = await request(h.port, {
                ...body([
                    { type: 'function', function: { name: 'first' } },
                    { type: 'function', function: { name: 'second' } },
                ]),
            });
            assert.equal(response.status, 200);
            const parsed = JSON.parse(response.body);
            const message = parsed.choices[0].message;
            assert.equal(message.content, null);
            assert.deepEqual(message.tool_calls.map((call: any) => call.function.name), ['first', 'second']);
        },
    },
    {
        name: 'live HTTP tool_use missing quota fails at natural stream completion',
        scenario: 'tool-use-missing-quota',
        run: async (h) => {
            const response = await request(h.port, {
                ...body([{ type: 'function', function: { name: 'declared' } }]),
                stream: true,
            });
            assert.equal(response.status, 502);
            assert.match(response.body, /omitted rate_limit_event/);
            assert.doesNotMatch(response.body, /tool_calls/);
        },
    },
    {
        name: 'live HTTP unsafe quota after tool_use fails before any answer',
        scenario: 'tool-use-overage',
        run: async (h) => {
            const response = await request(h.port, {
                ...body([{ type: 'function', function: { name: 'declared' } }]),
            });
            assert.equal(response.status, 429);
            assert.doesNotMatch(response.body, /tool_calls/);
        },
    },
    {
        name: 'live HTTP native Bash is terminal even when a valid result follows',
        scenario: 'native-bash',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 502);
            assert.match(response.body, /forbidden native tool/);
            assert.doesNotMatch(response.body, /fake answer/);
        },
    },
    {
        name: 'live HTTP delayed nonzero after result is not converted to success',
        scenario: 'delayed-nonzero-after-result',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 502);
            assert.match(response.body, /claude exited 7/);
            assert.doesNotMatch(response.body, /fake answer/);
        },
    },
    {
        name: 'live HTTP waits for genuine zero close after terminal result',
        scenario: 'delayed-zero-after-result',
        run: async (h) => {
            const started = Date.now();
            const response = await request(h.port, body());
            assert.equal(response.status, 200);
            assert.match(response.body, /fake answer/);
            assert.ok(Date.now() - started >= 120);
        },
    },
    {
        name: 'live HTTP missing quota after valid result fails before headers',
        scenario: 'missing-quota',
        run: async (h) => {
            const response = await request(h.port, { ...body(), stream: true });
            assert.equal(response.status, 502);
            assert.match(response.body, /omitted rate_limit_event/);
            assert.doesNotMatch(String(response.headers['content-type']), /text\/event-stream/);
        },
    },
    {
        name: 'live HTTP strict tool rejection is typed and fail-closed',
        scenario: 'undeclared-tool',
        run: async (h) => {
            const response = await request(h.port, {
                ...body(),
                tools: [{ type: 'function', function: { name: 'declared' } }],
            });
            assert.equal(response.status, 502);
            assert.match(response.body, /undeclared MCP tool/);
        },
    },
    {
        name: 'live HTTP accepts allowed_warning only with explicit no-overage evidence',
        scenario: 'success-warning',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 200);
            assert.match(response.body, /fake answer/);
            const observedHealth = JSON.parse((await health(h.port)).body);
            assert.equal(observedHealth.overageSeen, false);
            assert.equal(observedHealth.lastRateLimit.status, 'allowed_warning');
            assert.equal(observedHealth.lastRateLimit.isUsingOverage, false);
        },
    },
    {
        name: 'live HTTP natural nonzero exit fails after partial assistant output',
        scenario: 'partial-nonzero',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 502);
            assert.match(response.body, /claude exited 7/);
            assert.doesNotMatch(response.body, /partial before exit/);
        },
    },
    {
        name: 'live HTTP zero exit without terminal result fails after partial assistant output',
        scenario: 'partial-zero-no-result',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 502);
            assert.match(response.body, /without a terminal result event/);
            assert.doesNotMatch(response.body, /partial without terminal result/);
        },
    },
    {
        name: 'live HTTP natural nonzero auth-looking stdout is not an auth failure',
        scenario: 'auth-text-nonzero',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 502);
            assert.match(response.body, /claude exited 7/);
            assert.doesNotMatch(response.body, /authentication_error/);
            assert.doesNotMatch(response.body, /Renew with:/);
        },
    },
    {
        name: 'live HTTP natural nonzero classifies auth only after stderr drain',
        scenario: 'auth-stderr-nonzero',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 502);
            assert.match(response.body, /authentication_error/);
            assert.match(response.body, /Renew with:/);
        },
    },
    {
        name: 'live HTTP streaming overage fails before headers with JSON 429',
        scenario: 'overage',
        run: async (h) => {
            const response = await request(h.port, { ...body(), stream: true });
            assert.equal(response.status, 429);
            assert.match(String(response.headers['content-type']), /application\/json/);
            assert.doesNotMatch(String(response.headers['content-type']), /text\/event-stream/);
            assert.match(response.body, /isUsingOverage=true/);
            assert.doesNotMatch(response.body, /partial before overage/);
            const observedHealth = JSON.parse((await health(h.port)).body);
            assert.equal(observedHealth.overageSeen, true);
            assert.equal(observedHealth.lastRateLimit.status, 'allowed');
            assert.equal(observedHealth.lastRateLimit.isUsingOverage, true);
        },
    },
    {
        name: 'live HTTP unsafe quota evidence cannot be overwritten by a later safe event',
        scenario: 'overage-then-safe',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 429);
            const observedHealth = JSON.parse((await health(h.port)).body);
            assert.equal(observedHealth.overageSeen, true);
            assert.equal(observedHealth.lastRateLimit.isUsingOverage, true);
        },
    },
    {
        name: 'live HTTP rejected quota preserves structured status telemetry',
        scenario: 'quota-rejected',
        run: async (h) => {
            const response = await request(h.port, body());
            assert.equal(response.status, 429);
            const observedHealth = JSON.parse((await health(h.port)).body);
            assert.equal(observedHealth.lastRateLimit.status, 'rejected');
            assert.equal(observedHealth.lastRateLimit.isUsingOverage, false);
            assert.equal(observedHealth.overageSeen, false);
            assert.equal(observedHealth.status, 'degraded');
        },
    },
    {
        name: 'live HTTP streaming terminal failure stays a JSON 502 after partial text',
        scenario: 'partial-terminal',
        run: async (h) => {
            const response = await request(h.port, { ...body(), stream: true });
            assert.equal(response.status, 502);
            assert.match(String(response.headers['content-type']), /application\/json/);
            assert.doesNotMatch(response.body, /partial before terminal failure/);
        },
    },
];
for (const testCase of tests) {
    test(testCase.name, async () => {
        const harness = await startBridge(testCase.scenario);
        try {
            await testCase.run(harness);
        }
        finally {
            await stopBridge(harness);
        }
    });
}
test('live HTTP client disconnect tears down the whole fake subtree before the bridge request settles', async () => {
    const harness = await startBridge('hang');
    try {
        let requestError: Error | null = null;
        let requestDone!: () => void;
        const done = new Promise<void>((resolve) => { requestDone = resolve; });
        const req = http.request({
            host: '127.0.0.1',
            port: harness.port,
            path: '/v1/chat/completions',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
        });
        req.on('response', (res) => res.resume());
        req.on('error', (error: Error) => { requestError = error; requestDone(); });
        req.end(JSON.stringify(body()));
        await waitFor(() => existsSync(harness.marker));
        const pids = JSON.parse(readFileSync(harness.marker, 'utf8'));
        req.destroy();
        await Promise.race([done, sleep(2000)]);
        await waitFor(() => !pidAlive(pids.leaderPid) && !pidAlive(pids.descendantPid));
        const clientError: Error | null = requestError;
        assert.notEqual(clientError, null);
        assert.equal((await health(harness.port)).status, 200);
    }
    finally {
        await stopBridge(harness);
    }
});
test('live SIGTERM awaits shutdown cleanup for a TERM-ignoring fake subtree', async () => {
    const harness = await startBridge('hang');
    try {
        const requestPromise = request(harness.port, body()).catch(() => null);
        await waitFor(() => existsSync(harness.marker));
        const pids = JSON.parse(readFileSync(harness.marker, 'utf8'));
        harness.process.kill('SIGTERM');
        const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
            harness.process.once('exit', (code, signal) => resolve({ code, signal }));
        });
        await requestPromise;
        assert.equal(exit.code, 0);
        assert.equal(exit.signal, null);
        assert.equal(pidAlive(pids.leaderPid), false);
        assert.equal(pidAlive(pids.descendantPid), false);
    }
    finally {
        await stopBridge(harness);
    }
});

test('live supervisor reaps its reserved group after hard parent death', async () => {
    const harness = await startBridge('hang');
    try {
        const requestPromise = request(harness.port, body()).catch(() => null);
        await waitFor(() => existsSync(harness.marker));
        const pids = JSON.parse(readFileSync(harness.marker, 'utf8'));
        harness.process.kill('SIGKILL');
        await new Promise<void>((resolve) => harness.process.once('exit', () => resolve()));
        await requestPromise;
        await waitFor(() => !pidAlive(pids.leaderPid) && !pidAlive(pids.descendantPid));
    }
    finally {
        await stopBridge(harness);
    }
});

test('live HTTP unresolved sentinel residency poisons admission and blocks later chats', async () => {
    const harness = await startBridge('identity-lost');
    let workerPid: number | null = null;
    try {
        const first = await request(harness.port, body());
        assert.equal(first.status, 503);
        assert.match(first.body, /admission is blocked until restart/);
        workerPid = JSON.parse(readFileSync(harness.marker, 'utf8')).leaderPid;
        const second = await request(harness.port, body());
        assert.equal(second.status, 503);
        assert.match(second.body, /admission is blocked until restart/);
        const observed = JSON.parse((await health(harness.port)).body);
        assert.equal(observed.status, 'blocked');
        assert.equal(observed.admission, 'blocked');
        assert.equal(observed.blockedReason, 'worker_residency_unresolved');
        assert.equal(observed.activeRequests, 1);
    }
    finally {
        if (workerPid !== null && pidAlive(workerPid)) {
            try {
                process.kill(workerPid, 'SIGKILL');
            }
            catch {
                // The unresolved test worker may have exited during cleanup.
            }
        }
        await stopBridge(harness);
    }
});

test('live HTTP admission keeps the default Hermes overlap at two and rejects excess with Retry-After', async () => {
    const harness = await startBridge('hang');
    try {
        const first = request(harness.port, body(), undefined, CONCURRENCY_REQUEST_TIMEOUT_MS).catch(() => null);
        const second = request(harness.port, body(), undefined, CONCURRENCY_REQUEST_TIMEOUT_MS).catch(() => null);
        await waitFor(async () => {
            const observed = JSON.parse((await health(harness.port)).body);
            return observed.activeRequests === 2;
        });
        const rejected = await request(harness.port, body(), undefined, CONCURRENCY_REQUEST_TIMEOUT_MS);
        assert.equal(rejected.status, 429);
        assert.equal(rejected.headers['retry-after'], '1');
        const observed = JSON.parse((await health(harness.port)).body);
        assert.ok(observed.concurrencyRejections >= 1);
        harness.process.kill('SIGTERM');
        await Promise.all([first, second]);
    }
    finally {
        await stopBridge(harness);
    }
});
