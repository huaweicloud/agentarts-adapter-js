import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAguiPlaygroundProtocol, createAguiProtocol } from '@agentarts/dsh-agentarts-agui'
import type { RuntimeEvent, TurnHandle } from '@agentarts/harness-dsh-runtime'
import { AgentArtsRuntimeApp } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { expect, it } from 'vitest'
import { createAguiExecutor } from '../src/agui-playground.js'
import { createProtocolOptions } from '../src/protocol-options.js'
import type { HarnessRunner } from '../src/runner.js'

const TOKEN = 'a'.repeat(32)
const SKILLS = ['dsh-doc', 'office-xlsx']

function skillTurn(): TurnHandle {
    const events = (async function* (): AsyncGenerator<RuntimeEvent> {
        for (const skill of SKILLS) {
            yield { type: 'tool_call', toolCallId: `call-${skill}`, name: 'skill', title: 'skill',
                status: 'in_progress', rawInput: { name: skill } }
            yield { type: 'tool_call_update', toolCallId: `call-${skill}`, status: 'completed', rawOutput: { ok: true } }
        }
    })()
    return {
        events,
        result: Promise.resolve({ ok: true, output: 'done', thought: '', stopReason: 'end_turn',
            sessionId: 'session', acpSessionId: 'acp-session', cwd: '/workspace', error: null }),
        cancel() {},
        answerPermission: () => false,
    }
}

function runner(): HarnessRunner {
    return {
        ready: true,
        async start() {},
        async dispose() {},
        async runTurn() { return skillTurn() },
    }
}

async function serve(route: '/ag-ui' | '/ag-ui/playground') {
    const directory = await mkdtemp(join(tmpdir(), 'adapter-agui-skill-'))
    const options = createProtocolOptions(runner(), {
        AGENTARTS_PROTOCOL_TOKEN: TOKEN,
        AGENTARTS_PROTOCOL_STORAGE_DIR: directory,
        AGENTARTS_AGUI_REPLAY_BY_RUN_ID: '1',
    })
    const app = new AgentArtsRuntimeApp()
    if (route === '/ag-ui') app.use(createAguiProtocol(options))
    else app.use(createAguiPlaygroundProtocol({
        ...options,
        executePlayground: createAguiExecutor(async () => skillTurn()),
    }))
    const server = app.run('127.0.0.1', 0)
    await once(server, 'listening')
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${route}`
    return {
        base,
        close: async () => {
            await app.shutdown()
            server.closeAllConnections()
            await new Promise<void>(resolve => server.close(() => resolve()))
            await rm(directory, { recursive: true, force: true })
        },
    }
}

function post(base: string, body: unknown) {
    return fetch(base, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
    })
}

async function frames(response: Response) {
    expect(response.status).toBe(200)
    return (await response.text()).split('\n\n')
        .filter(frame => frame.startsWith('data:'))
        .map(frame => JSON.parse(frame.slice(5).trim()))
}

it.each(['/ag-ui', '/ag-ui/playground'] as const)('preserves skill identity in %s events and replay history', async route => {
    const { base, close } = await serve(route)
    try {
        const input = { threadId: 'thread', runId: 'run', messages: [{ id: 'user', role: 'user', content: 'load skills' }] }
        const events = await frames(await post(base, input))
        expect(events.filter(event => event.type === 'TOOL_CALL_START').map(event => event.toolCallName))
            .toEqual(SKILLS.map(skill => `skill:${skill}`))
        expect(events.filter(event => event.type === 'TOOL_CALL_ARGS').map(event => JSON.parse(event.delta)))
            .toEqual(SKILLS.map(name => ({ name })))
        const updates = events.filter(event => event.name === 'chat.tool_update')
        expect(updates.map(event => event.value)).toEqual(route === '/ag-ui/playground'
            ? SKILLS.map(skill => ({ tool_call_id: `call-${skill}`, status: 'in_progress', tool_name: `skill:${skill}` }))
            : [])

        const replay = await frames(await post(base, { threadId: 'thread', runId: 'run' }))
        const calls = replay.filter(event => event.type === 'MESSAGES_SNAPSHOT')
            .flatMap(event => event.messages)
            .flatMap(message => message.toolCalls ?? [])
        expect(calls.map(call => call.function.name)).toEqual(SKILLS.map(skill => `skill:${skill}`))
        expect(calls.map(call => JSON.parse(call.function.arguments))).toEqual(SKILLS.map(name => ({ name })))
    } finally {
        await close()
    }
})
