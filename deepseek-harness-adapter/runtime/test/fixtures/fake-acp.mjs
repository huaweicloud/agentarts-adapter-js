#!/usr/bin/env node
/**
 * Minimal ACP fixture: initialize, session/new, session/prompt.
 * Emits token-marked chunks followed by the committed block, then end_turn.
 */
import { createInterface } from 'node:readline'
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Stand in for the session-bootstrap Host plugin so resume tests can attach an
// externally assigned id. The runtime passes its child-private mailbox here.
const bootstrapMailbox = process.env.DSH_AGENTARTS_BOOTSTRAP_DIR
if (bootstrapMailbox !== undefined && bootstrapMailbox !== '') {
    writeFileSync(join(bootstrapMailbox, 'ready'), '')
    const responder = setInterval(() => {
        let names
        try {
            names = readdirSync(bootstrapMailbox)
        } catch {
            return
        }
        for (const name of names) {
            if (!name.endsWith('.request')) continue
            const response = join(bootstrapMailbox, name.replace(/\.request$/, '.response'))
            if (names.includes(name.replace(/\.request$/, '.response'))) continue
            try {
                const body = JSON.parse(readFileSync(join(bootstrapMailbox, name), 'utf8'))
                const temporary = response + '.tmp'
                writeFileSync(temporary, JSON.stringify({
                    ok: true, sessionId: body.sessionId, cwd: body.cwd, reused: false, nonce: body.nonce,
                }))
                renameSync(temporary, response)
            } catch {
                // The client withdraws its request when the turn aborts.
            }
        }
    }, 10)
    responder.unref()
}

// Stand in for the turn-control Host plugin. Monitoring values are installed per
// prepare and restored on release, matching the production plugin's contract.
const controlMailbox = process.env.DSH_AGENTARTS_CONTROL_DIR
const MONITORING_KEYS = ['AGENTARTS_AGENT_PROJECT_ID', 'AGENTARTS_WORKSPACE_ID', 'AGENTARTS_USER_ID', 'AGENTARTS_CHANNEL_ID']
const monitoringRestores = new Map()
const questions = new Map()
function restoreMonitoring(sessionId) {
    const previous = monitoringRestores.get(sessionId)
    if (!previous) return
    for (const key of MONITORING_KEYS) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
    }
    monitoringRestores.delete(sessionId)
}
if (controlMailbox !== undefined && controlMailbox !== '') {
    writeFileSync(join(controlMailbox, 'ready'), '')
    const responder = setInterval(() => {
        let names
        try { names = readdirSync(controlMailbox) } catch { return }
        for (const name of names) {
            if (!name.endsWith('.request')) continue
            const response = join(controlMailbox, name.replace(/\.request$/, '.response'))
            try {
                const body = JSON.parse(readFileSync(join(controlMailbox, name), 'utf8'))
                if (body.command === 'answer') {
                    questions.get(body.sessionId)?.()
                    questions.delete(body.sessionId)
                }
                if (body.command === 'prepare') {
                    const previous = {}
                    for (const key of MONITORING_KEYS) {
                        previous[key] = process.env[key]
                        const value = body.payload?.monitoringEnv?.[key]
                        if (typeof value === 'string' && value !== '') process.env[key] = value
                        else delete process.env[key]
                    }
                    monitoringRestores.set(body.sessionId, previous)
                } else if (body.command === 'release') {
                    restoreMonitoring(body.sessionId)
                }
                const temporary = response + '.tmp'
                writeFileSync(temporary, JSON.stringify({ ok: true }))
                renameSync(temporary, response)
            } catch {
                // The client withdraws its request when the turn aborts.
            }
        }
    }, 10)
    responder.unref()
}

const expectedKey = process.env.FAKE_ACP_EXPECT_MODEL_API_KEY
if (expectedKey !== undefined && process.env.MODEL_API_KEY !== expectedKey) {
    throw new Error('Fixture did not receive the expected model key at launch')
}

const expectedTokenStream = process.env.FAKE_ACP_EXPECT_TOKEN_STREAM
if (expectedTokenStream !== undefined && process.env.DSH_ACP_TOKEN_STREAM !== expectedTokenStream) {
    throw new Error('Fixture did not receive the expected ACP token stream setting at launch')
}

const lines = createInterface({ input: process.stdin })
let sessionId = 'fake-session'
let attempt = 0
const pending = new Map()
const permissionReplies = new Map()
let workspace = process.cwd()

function send(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`)
}

function update(update) {
    send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update },
    })
}

lines.on('line', async (line) => {
    let message
    try {
        message = JSON.parse(line)
    } catch {
        return
    }
    if (message.method === 'session/cancel') {
        pending.get(message.params.sessionId)?.({ stopReason: 'cancelled' })
        pending.delete(message.params.sessionId)
        return
    }
    if (message.method === undefined) {
        permissionReplies.get(message.id)?.(message.result)
        permissionReplies.delete(message.id)
        return
    }
    if (message.id === undefined) return
    const reply = (result) =>
        send({ jsonrpc: '2.0', id: message.id, result })

    if (message.method === 'initialize') {
        if (process.env.FAKE_ACP_STDERR) process.stderr.write(process.env.FAKE_ACP_STDERR)
        reply({
            protocolVersion: 1,
            agentCapabilities: {},
            agentInfo: { name: 'fake-acp', version: '1.0.0' },
        })
        return
    }
    if (message.method === 'session/new') {
        sessionId = `fake-${++attempt}`
        workspace = message.params?.cwd ?? workspace
        if (process.env.FAKE_ACP_ENV_SNAPSHOT) {
            writeFileSync(process.env.FAKE_ACP_ENV_SNAPSHOT, JSON.stringify({
                memorySpace: process.env.AGENTARTS_MEMORY_SPACE_ID,
                memoryEndpoint: process.env.AGENTARTS_MEMORY_DATA_ENDPOINT,
                memoryAuthType: process.env.AGENTARTS_MEMORY_AUTH_TYPE,
                memoryApiKey: process.env.HUAWEICLOUD_SDK_MEMORY_API_KEY,
                knowledgeBases: process.env.DSH_KNOWLEDGE_BASE_CONFIG,
                monitoring: Object.fromEntries(MONITORING_KEYS.map(key => [key, process.env[key]])),
            }))
        }
        let configOptions = []
        if (process.env.FAKE_ACP_PLAYGROUND_SNAPSHOT) {
            const rows = process.argv.slice(2).filter(value => value.endsWith('playground.patch.yml'))
            const sandbox = process.env.AGENTRUN_DIR
            writeFileSync(process.env.FAKE_ACP_PLAYGROUND_SNAPSHOT, JSON.stringify({
                sandbox,
                patch: rows.map(file => readFileSync(file, 'utf8')).join('\n'),
                allowedTools: process.env.AGENTARTS_PLAYGROUND_ALLOWED_TOOLS,
                browser: process.env.DSH_AGENTARTS_BROWSER_NAME,
                browserId: process.env.DSH_AGENTARTS_BROWSER_ID,
                browserStorage: process.env.DSH_AGENTARTS_BROWSER_STORAGE_CONFIG,
                browserApiKey: process.env.DSH_AGENTARTS_BROWSER_API_KEY,
                browserSdkApiKey: process.env.HUAWEICLOUD_SDK_BROWSER_API_KEY,
                codeInterpreterName: process.env.DSH_AGENTARTS_CODE_INTERPRETER_NAME,
                codeInterpreterEndpoint: process.env.DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT,
                codeInterpreterAuth: process.env.DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE,
                codeInterpreterStorage: process.env.DSH_AGENTARTS_CODE_INTERPRETER_STORAGE_CONFIG,
                codeInterpreterApiKey: process.env.DSH_AGENTARTS_CODE_INTERPRETER_API_KEY,
                codeInterpreterSdkApiKey: process.env.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY,
                interpreter: process.env.AGENTARTS_PLAYGROUND_INTERPRETER !== undefined,
                memorySpace: process.env.AGENTARTS_MEMORY_SPACE_ID,
                memoryAuthType: process.env.AGENTARTS_MEMORY_AUTH_TYPE,
                knowledgeBases: process.env.DSH_KNOWLEDGE_BASE_CONFIG,
                monitoring: Object.fromEntries(MONITORING_KEYS.map(key => [key, process.env[key]])),
                generalInterpreterEnabled: process.env.DSH_AGENTARTS_CODE_INTERPRETER_ENABLED,
                mcp: (message.params.mcpServers ?? []).map(({ name, url, headers }) =>
                    ({ name, url, authenticated: headers?.some(header => header.name === 'Authorization') ?? false })),
            }))
            configOptions = [{ id: 'model', type: 'select',
                options: [{ value: '["agentarts-model","debug-model"]', name: 'Debug model' }] }]
        }
        if (process.env.FAKE_ACP_MODEL) {
            configOptions = [{ id: 'model', type: 'select', options: [
                ...(configOptions[0]?.options ?? []),
                { value: JSON.stringify(['agentarts-model', process.env.FAKE_ACP_MODEL]), name: process.env.FAKE_ACP_MODEL },
            ] }]
        }
        reply({ sessionId, configOptions })
        return
    }
    if (message.method === 'session/list') {
        reply({
            // dsh-acp lists persisted sessions as { sessionId, cwd } only.
            sessions: [{ sessionId, cwd: workspace }],
            nextCursor: null,
        })
        return
    }
    if (message.method === 'session/resume') {
        const id = message.params?.sessionId
        // Mirrors dsh-acp: the response carries config options only, never the id.
        const rejectWith = (text) =>
            send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: text } })
        if (typeof id !== 'string' || id === '') return rejectWith('sessionId is required')
        if (id.startsWith('missing-')) return rejectWith(`session is not resumable: ${id}`)
        if (id.startsWith('busy-')) return rejectWith(`session is already active: ${id}`)
        if (id.startsWith('wrong-cwd-')) {
            return rejectWith(`session cwd does not match: ${message.params?.cwd}`)
        }
        sessionId = id
        workspace = message.params?.cwd ?? workspace
        reply({ configOptions: [] })
        return
    }
    if (message.method === 'session/prompt') {
        sessionId = message.params.sessionId
        if (process.env.FAKE_ACP_MONITOR_SNAPSHOT) {
            writeFileSync(process.env.FAKE_ACP_MONITOR_SNAPSHOT, JSON.stringify(
                Object.fromEntries(MONITORING_KEYS.map(key => [key, process.env[key]]))))
        }
        if (process.env.FAKE_ACP_INTERPRETER_SESSION_ID) {
            const { sessionFile } = JSON.parse(process.env.AGENTARTS_PLAYGROUND_INTERPRETER)
            writeFileSync(sessionFile, process.env.FAKE_ACP_INTERPRETER_SESSION_ID)
        }
        if (process.env.FAKE_ACP_PLAYGROUND_SNAPSHOT && message.params.prompt[0]?.text === 'check prompt') {
            const source = join(process.env.DSH_SYSTEM_PROMPT_DIR, `${sessionId}.json`)
            const { text } = JSON.parse(readFileSync(source, 'utf8'))
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
            reply({ stopReason: 'end_turn' })
            return
        }
        const query = message.params.prompt[0]?.text
        if (query === 'agui-question' || query === 'agui-error') {
            const sample = inputTokens => update({ sessionUpdate: 'agentarts_model_usage', model: 'test-model',
                latency: 20, firstToken: 10, resultType: 'answer', usage: { inputTokens, cacheReadTokens: 2, outputTokens: 3 } })
            sample(5)
            update({ sessionUpdate: 'usage_update', used: 999, size: 1000 })
            sample(7)
            if (query === 'agui-error') {
                send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'hidden-secret /private/credentials' } })
                return
            }
            pending.set(sessionId, reply)
            questions.set(sessionId, () => {
                pending.delete(message.params.sessionId)
                sample(1)
                update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answered' } })
                reply({ stopReason: 'end_turn' })
            })
            update({ sessionUpdate: 'agentarts_question', id: 'question', source: 'ask_user_interrupt',
                questions: [{ question: 'Choose', options: [{ label: 'Yes' }] }] })
            return
        }
        if (message.params.prompt[0]?.text === 'public-reasoning') {
            for (const name of ['mcp__gateway-wqs__gaodemcp_maps_geo', 'plugin_lint']) {
                update({ sessionUpdate: 'tool_call', toolCallId: name, name, status: 'in_progress', rawInput: { limit: 1, token: 'hidden-secret' } })
                // Default DSH reports progress only on tool_call. Also exercise redundant updates.
                if (name === 'plugin_lint') update({ sessionUpdate: 'tool_call_update', toolCallId: name, status: 'in_progress' })
                update({ sessionUpdate: 'tool_call_update', toolCallId: name, status: 'completed', rawOutput: { ok: true, secret: 'hidden-secret' } })
            }
            update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'PUBLIC_FIXTURE' } })
        }
        if (['permission', 'permission-after-text', 'late-permission'].includes(message.params.prompt[0]?.text)) {
            if (message.params.prompt[0]?.text === 'late-permission')
                await new Promise(resolve => setTimeout(resolve, 1700))
            if (message.params.prompt[0]?.text === 'permission-after-text') {
                for (const [sessionUpdate, text] of [['agent_thought_chunk', 'plan'], ['agent_message_chunk', 'BEFORE']]) {
                    update({ sessionUpdate, content: { type: 'text', text: text + '-preview' },
                        _meta: { 'dsh-acp/token': true, attemptId: 'before' } })
                    update({ sessionUpdate, content: { type: 'text', text } })
                }
            }
            const id = 'permission-' + message.id
            pending.set(sessionId, reply)
            permissionReplies.set(id, result => {
                if (!pending.delete(message.params.sessionId)) return
                update({ sessionUpdate: 'agent_message_chunk', content: {
                    type: 'text', text: result?.outcome?.optionId ?? result?.outcome?.outcome ?? 'missing',
                } })
                reply({ stopReason: 'end_turn' })
            })
            send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
                sessionId, toolCall: { toolCallId: 'call-approval' },
                options: [
                    { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
                    { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
                ],
            } })
            return
        }
        if (message.params.prompt[0]?.text === 'hang') {
            pending.set(sessionId, reply)
            return
        }
        if (message.params.prompt[0]?.text === 'fail-prompt') {
            send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'fixture prompt failed' } })
            return
        }
        if (message.params.prompt[0]?.text === 'malformed-stdout') {
            process.stdout.write('fixture-private-output\nnull\n[]\ntrue\n')
        }
        if (message.params.prompt[0]?.text === 'ignore-cancel') return
        if (message.params.prompt[0]?.text === 'flood') {
            for (let i = 0; i < 1200; i++) update({ sessionUpdate: 'usage_update', used: i, size: 2000 })
        }
        const scenario = message.params.prompt[0]?.text
        if (['live-preview', 'live-retry', 'live-diverge', 'live-many-retries', 'live-prefix-retries'].includes(scenario)) {
            const preview = (channel, text, attemptId, reset = false) => update({
                sessionUpdate: 'agent_' + channel + '_chunk', content: { type: 'text', text },
                _meta: { 'dsh-acp/token': true, attemptId, ...(reset ? { 'dsh-acp/attempt-reset': 'retry' } : {}) },
            })
            if (scenario === 'live-prefix-retries') {
                update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'prefix' } })
                update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'plan-' } })
            }
            const retries = scenario.endsWith('-retries') ? 8 : scenario === 'live-retry' ? 1 : 0
            for (let i = 0; i < retries; i++) {
                preview('thought', 'discard-reason', 'failed')
                preview('message', 'discard-text', 'failed')
                preview('message', '', 'failed', true)
            }
            preview('thought', 'think', 'good')
            preview('thought', '😀', 'good')
            preview('message', 'hi', 'good')
            preview('message', 'hi', 'good')
            if (scenario === 'live-preview') {
                // Neither commit is possible until the HTTP client sees BOTH previews.
                while (!existsSync(process.env.FAKE_ACP_STREAM_GATE))
                    await new Promise(resolve => setTimeout(resolve, 10))
            }
            const changed = scenario === 'live-diverge'
            update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: changed ? 'correct' : 'think😀' } })
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: changed ? 'hihi!' : 'hihi' } })
            reply({ stopReason: 'end_turn' })
            return
        }
        if (message.params.prompt[0]?.text === 'retry-preview') {
            for (const text of ['Discard me', '']) {
                update({ sessionUpdate: 'agent_message_chunk', messageId: 'token-failed',
                    content: { type: 'text', text }, _meta: { 'dsh-acp/token': true, attemptId: 'failed',
                        ...(text === '' ? { 'dsh-acp/attempt-reset': 'retry' } : {}) } })
            }
        }
        const text = message.params.prompt[0]?.text === 'long-correction' ? 'Answer ' + '界😀'.repeat(1500) : 'Hello'
        update({
            sessionUpdate: 'agent_message_chunk',
            messageId: 'token-a1',
            content: { type: 'text', text: 'Hel' },
            _meta: { 'dsh-acp/token': true, attemptId: 'a1', revision: 1 },
        })
        update({
            sessionUpdate: 'agent_message_chunk',
            messageId: 'token-a1',
            content: { type: 'text', text: 'lo' },
            _meta: { 'dsh-acp/token': true, attemptId: 'a1', revision: 2 },
        })
        update({
            sessionUpdate: 'agent_message_chunk',
            messageId: 'committed-a1',
            content: { type: 'text', text },
        })
        update({
            sessionUpdate: 'tool_call',
            toolCallId: 'call-1',
            title: 'echo',
            name: 'echo',
            kind: 'other',
            status: 'pending',
            rawInput: { text },
        })
        update({
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call-1',
            status: 'completed',
            rawOutput: { ok: true },
        })
        reply({ stopReason: 'end_turn' })
        return
    }
    if (message.method === 'session/close') {
        reply({})
        return
    }
    if (message.method === 'session/set_config_option') {
        reply({ configOptions: [] })
        return
    }
    reply({})
})
