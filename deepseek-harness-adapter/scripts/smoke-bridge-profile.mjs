/** Verify the vendored AgentArts ACP bridge through the real profile mechanism.
 *
 * Unlike smoke-platform-session.mjs (which drives the adapter over HTTP with
 * hand-written profile patches), this script exercises the production profile
 * path end to end: materializeProfile() vendors the bridge bundle into
 * DSH_HOME/profiles/acp, the bundle patch swaps the official `acp` row for the
 * `acp-agentarts` row, and a source checkout of the dsh CLI serves ACP from
 * that profile. Assertions cover capability advertisement, exact-ID session
 * creation, legacy UUID behavior, and the journal landing under the platform
 * ID in the profile's session store.
 *
 * Usage: node scripts/smoke-bridge-profile.mjs <deepseek-harness checkout>
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readdir, readFile, realpath, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadAdapterConfig } from '../adapter/dist/config.js'
import { materializeProfile } from '../adapter/dist/patch.js'

const EXTENSION = 'com.huaweicloud-agentarts/managed'
const PROTOCOL_VERSION = 1
const [dshRootArg] = process.argv.slice(2)
assert.ok(dshRootArg, 'Usage: node scripts/smoke-bridge-profile.mjs <deepseek-harness checkout>')
const dshRoot = resolve(dshRootArg)
// The built CLI entry: the source entry uses const-enum inlining that only the
// repo's own build applies, so booting src/ directly under tsx cannot resolve
// runtime exports like FiberState.
const dshBin = join(dshRoot, 'apps/cli/lib/bin.js')

const root = await mkdtemp(join(tmpdir(), 'dsh-bridge-profile-'))
await mkdir(join(root, 'workspace'), { recursive: true })
const workspace = await realpath(join(root, 'workspace'))
const project = join(workspace, 'project')
await mkdir(project, { recursive: true })
const agentrunDir = join(root, 'agentrun')
const dshHome = join(root, 'dsh-home')
// The stock jsonl persistence row roots journals at dshHomePath('sessions');
// this smoke runs without the 'persistence' feature so the stock row stays
// active (the vendored cloud-persistence plugin pins the image's exact dsh).
const sessionsRoot = join(dshHome, 'sessions')
const sessionId = 'Sandbox_Profile-Swap'

const modelRequests = []
const http = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined
    modelRequests.push(body)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of [
        { type: 'message_start', message: { id: 'local', type: 'message', role: 'assistant', model: 'fixture', content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'profile answer' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
    ]) response.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
    return response.end()
})
http.listen(0, '127.0.0.1')
await once(http, 'listening')
const origin = 'http://127.0.0.1:' + http.address().port

const env = {
    PATH: process.env.PATH,
    HOME: dshHome,
    DSH_HOME: dshHome,
    AGENTRUN_DIR: agentrunDir,
    DSH_AGENT_CWD: workspace,
    DSH_CLOUD_PERF: 'managed-sessions',
    MODEL_PROVIDER: 'anthropic',
    MODEL_API_KEY: 'fixture-key',
    DSH_TELEMETRY_DISABLED: '1',
    AGENT_METADATA: JSON.stringify({
        agent_metadata: {
            system_prompt: '',
            model_config: { name: 'fixture', base_url: origin + '/anthropic', api_key: 'fixture-key' },
        },
    }),
}

/** Materialize the production profile (vendoring + bundle list + rendered patch). */
const config = loadAdapterConfig({ cwd: root, env, argv: {} })
const rendered = materializeProfile(config)
const manifest = JSON.parse(await readFile(join(rendered.profileDir, 'package.json'), 'utf8'))
assert.ok(manifest.dsh.profile.bundles.includes('@agentarts/dsh-agentarts-acp'),
    'bridge bundle is in the profile bundle list')

/** Minimal ndjson JSON-RPC client over the spawned dsh CLI. */
const child = spawn(process.execPath, [dshBin, '--profile', 'acp'], {
    env, stdio: ['pipe', 'pipe', 'inherit'], cwd: workspace,
})
let nextId = 1
const pending = new Map()
let buffer = ''
child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        const message = JSON.parse(line)
        const waiter = pending.get(message.id)
        if (waiter) {
            pending.delete(message.id)
            message.error ? waiter.reject(new Error(JSON.stringify(message.error))) : waiter.resolve(message.result)
        }
    }
})
const request = (method, params) => {
    const id = nextId++
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    return new Promise((resolvePromise, rejectPromise) => {
        pending.set(id, { resolve: resolvePromise, reject: rejectPromise })
        setTimeout(() => {
            if (pending.delete(id)) rejectPromise(new Error(method + ' timed out'))
        }, 60_000)
    })
}

try {
    const initialized = await request('initialize', {
        protocolVersion: PROTOCOL_VERSION, clientCapabilities: {},
    })
    assert.deepEqual(initialized.agentCapabilities._meta?.[EXTENSION],
        { version: 1, capabilities: ['sessionAlignment'] },
        'the vendored bridge advertises the managed-session extension')

    const standard = await request('session/new', { cwd: project, mcpServers: [] })
    assert.match(standard.sessionId, /^[0-9a-f-]{36}$/, 'a request without the extension keeps a random UUID')
    assert.equal(standard._meta, undefined)

    const created = await request('session/new', {
        cwd: project, mcpServers: [],
        _meta: { [EXTENSION]: { version: 1, session: { id: sessionId, workspaceRoot: workspace } } },
    })
    assert.equal(created.sessionId, sessionId, 'the platform session id becomes the ACP session id')
    assert.deepEqual(created._meta?.[EXTENSION], { version: 1, session: { cwd: project, reused: false } })
    await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] })
    await request('session/close', { sessionId })
    assert.ok(modelRequests.length > 0, 'a turn reached the fixture model through the rendered provider row')
    // The model request carries the prompt plus DSH's environment reminder (a
    // separate user-role message, ordered last); count only real prompts.
    const isReminder = message => JSON.stringify(message.content).includes('<system-reminder>')
    const userTurns = modelRequests.at(-1).messages.filter(message => message.role === 'user' && !isReminder(message))
    assert.equal(userTurns.length, 1, 'the model request carries the prompt exactly once: '
        + JSON.stringify(modelRequests.at(-1).messages.map(message => message.role)))

    const stored = await readdir(sessionsRoot, { recursive: true })
    assert.ok(stored.some(path => path.includes(sessionId)),
        'the profile session store holds the journal under the exact platform id')

    console.log('OK: profile-mechanism bridge swap, capability advertisement, exact-ID create, legacy UUID, journal keyed by platform id')
} finally {
    child.kill('SIGKILL')
    http.closeAllConnections()
    await new Promise(done => http.close(done))
    await rm(root, { recursive: true, force: true })
}
