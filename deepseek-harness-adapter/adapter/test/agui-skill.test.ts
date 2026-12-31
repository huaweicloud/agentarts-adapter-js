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
const CALLS = [
    { id: 'read', name: 'read', display: 'read', input: { file_path: 'fixture.ts' } },
    { id: 'write', name: 'write', display: 'write', input: { file_path: 'fixture.ts', content: 'after' } },
    { id: 'edit', name: 'edit', display: 'edit', input: { file_path: 'fixture.ts', old_string: 'before', new_string: 'after' } },
    { id: 'dsh-doc', name: 'skill', display: 'skill:dsh-doc', input: { name: 'dsh-doc' } },
    { id: 'office-xlsx', name: 'skill', display: 'skill:office-xlsx', input: { name: 'office-xlsx' } },
] as const

function toolTurn(): TurnHandle {
    const events = (async function* (): AsyncGenerator<RuntimeEvent> {
        for (const call of CALLS) {
            yield { type: 'tool_call', toolCallId: `call-${call.id}`, name: call.name, title: call.name,
                status: 'in_progress', rawInput: call.input }
            yield { type: 'tool_call_update', toolCallId: `call-${call.id}`, status: 'completed', rawOutput: { ok: true } }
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
        async runTurn() { return toolTurn() },
        async runAgui() { return toolTurn() },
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
        executePlayground: createAguiExecutor(async () => toolTurn()),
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

it.each(['/ag-ui', '/ag-ui/playground'] as const)('preserves ordinary tool names and skill identity in %s events and replay history', async route => {
    const { base, close } = await serve(route)
    try {
        const input = { threadId: 'thread', runId: 'run', messages: [{ id: 'user', role: 'user', content: 'load skills' }] }
        const events = await frames(await post(base, input))
        expect(events.filter(event => event.type === 'TOOL_CALL_START').map(event => event.toolCallName))
            .toEqual(CALLS.map(call => call.display))
        expect(events.filter(event => event.type === 'TOOL_CALL_ARGS').map(event => JSON.parse(event.delta)))
            .toEqual(CALLS.map(call => call.input))
        const updates = events.filter(event => event.name === 'chat.tool_update')
        expect(updates.map(event => event.value)).toEqual(CALLS.map(call => ({
            tool_call_id: `call-${call.id}`, status: 'in_progress', tool_name: call.display,
        })))

        const replay = await frames(await post(base, { threadId: 'thread', runId: 'run' }))
        const calls = replay.filter(event => event.type === 'MESSAGES_SNAPSHOT')
            .flatMap(event => event.messages)
            .flatMap(message => message.toolCalls ?? [])
        expect(calls.map(call => call.function.name)).toEqual(CALLS.map(call => call.display))
        expect(calls.map(call => JSON.parse(call.function.arguments))).toEqual(CALLS.map(call => call.input))
    } finally {
        await close()
    }
})
