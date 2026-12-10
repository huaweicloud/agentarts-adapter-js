import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as mcpStartup from '../plugins/mcp-startup.mjs'

function deferred() {
    let resolve!: (value?: any) => void
    const promise = new Promise<any>((res) => { resolve = res })
    return { promise, resolve }
}

function observe(value: unknown) {
    let state = 'pending'
    const done = Promise.resolve(value).then(
        () => { state = 'fulfilled'; return state },
        () => { state = 'rejected'; return state },
    )
    return { done, state: () => state }
}

async function nextTurn(): Promise<void> {
    await new Promise<void>((resolve) => { setImmediate(resolve) })
}

async function settlesWithin(promise: Promise<unknown>, timeoutMs = 200): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => { reject(new Error('operation did not settle')) }, timeoutMs)
            }),
        ])
    } finally {
        clearTimeout(timer)
    }
}

async function setup() {
    const ctx = new Context()
    const calls: string[] = []
    const agents = {
        async create(options: any) {
            calls.push('create')
            return options.setup(ctx, { id: 'created-agent' })
        },
        async resume(options: any) {
            calls.push('resume')
            return options.setup(ctx, { id: 'resumed-agent' })
        },
    }
    ctx.provide('agents', agents)
    const policy = ctx.plugin(mcpStartup)
    await policy
    return { ctx, agents, calls, policy }
}

beforeEach(() => {
    vi.stubEnv('DSH_ACP_MCP_STARTUP_MODE', 'background')
    vi.stubEnv('DSH_ACP_MCP_STARTUP_TIMEOUT_MS', '1234')
})

afterEach(() => {
    vi.unstubAllEnvs()
})

describe('ACP MCP startup policy', () => {
    it.each(['create', 'resume'] as const)('%s releases only the ACP wait while the real MCP fiber retains cleanup', async (method) => {
        const { agents, calls, policy } = await setup()
        const ready = deferred()
        const entered = deferred()
        let realFiber: any
        let finished = false
        let cleaned = false
        const mcp = {
            name: 'mcp-client',
            async apply(scope: any, config: any) {
                realFiber = scope.fiber
                entered.resolve(config)
                scope.effect(() => () => { cleaned = true }, 'test cleanup')
                await ready.promise
                finished = true
            },
        }
        try {
            const creating = agents[method]({
                setup: async (agentCtx: any, agent: any) => {
                    await agentCtx.plugin(mcp, {
                        failOnStartupError: true,
                        reconnect: { enabled: true, maxAttempts: 7 },
                    })
                    return agent.id
                },
            })
            expect(await settlesWithin(creating)).toBe(method === 'create' ? 'created-agent' : 'resumed-agent')
            expect(calls).toEqual([method])
            expect(await entered.promise).toMatchObject({
                failOnStartupError: false,
                startupTimeoutMs: 1234,
                reconnect: { enabled: true, maxAttempts: 7 },
            })
            expect(finished).toBe(false)

            const disposing = realFiber.dispose()
            await nextTurn()
            expect(cleaned).toBe(false)
            ready.resolve()
            await disposing
            expect(cleaned).toBe(true)
        } finally {
            ready.resolve()
            await realFiber?.dispose()
            await policy.dispose()
        }
    })

    it('starts multiple MCP fibers without serializing their initial connections', async () => {
        const { agents, policy } = await setup()
        const gates = [deferred(), deferred()]
        const entered: string[] = []
        const realFibers: any[] = []
        const mcp = {
            name: 'mcp-client',
            async apply(scope: any, config: any) {
                realFibers.push(scope.fiber)
                const index = config.serverName === 'first' ? 0 : 1
                entered.push(config.serverName)
                await gates[index].promise
            },
        }
        try {
            await agents.create({
                setup: async (agentCtx: any) => {
                    await agentCtx.plugin(mcp, { serverName: 'first', failOnStartupError: true })
                    await agentCtx.plugin(mcp, { serverName: 'second', failOnStartupError: true })
                },
            })
            expect(entered.sort()).toEqual(['first', 'second'])
        } finally {
            gates.forEach(gate => { gate.resolve() })
            await Promise.all(realFibers.map(fiber => fiber.dispose()))
            await policy.dispose()
        }
    })

    it('allows the MCP supervisor to retry without recreating the Agent session', async () => {
        const { agents, calls, policy } = await setup()
        const connected = deferred()
        let realFiber: any
        let attempts = 0
        const mcp = {
            name: 'mcp-client',
            async apply(scope: any, config: any) {
                realFiber = scope.fiber
                attempts++
                if (attempts === 1) {
                    if (config.failOnStartupError) throw new Error('initial connection failed')
                    setImmediate(() => {
                        attempts++
                        connected.resolve()
                    })
                    return
                }
                connected.resolve()
            },
        }
        try {
            await agents.create({
                setup: (agentCtx: any) => agentCtx.plugin(mcp, { failOnStartupError: true }),
            })
            expect(attempts).toBe(1)
            await settlesWithin(connected.promise)
            expect(attempts).toBe(2)
            expect(calls).toEqual(['create'])
        } finally {
            await realFiber?.dispose()
            await policy.dispose()
        }
    })

    it('does not change the wait behavior or config of non-MCP plugins', async () => {
        const { agents, policy } = await setup()
        const ready = deferred()
        const entered = deferred()
        let realFiber: any
        const other = {
            name: 'other-plugin',
            async apply(scope: any, config: any) {
                realFiber = scope.fiber
                entered.resolve(config)
                await ready.promise
            },
        }
        try {
            const creating = agents.create({
                setup: (agentCtx: any) => agentCtx.plugin(other, { failOnStartupError: true }),
            })
            const waiting = observe(creating)
            expect(await entered.promise).toEqual({ failOnStartupError: true })
            await nextTurn()
            expect(waiting.state()).toBe('pending')
            ready.resolve()
            expect(await waiting.done).toBe('fulfilled')
        } finally {
            ready.resolve()
            await realFiber?.dispose()
            await policy.dispose()
        }
    })

    it.each([
        { mode: 'foreground', failOnStartupError: false, expected: 'fulfilled' },
        { mode: 'strict', failOnStartupError: true, expected: 'rejected' },
    ])('$mode retains the startup wait and applies the expected failure policy', async ({ mode, failOnStartupError, expected }) => {
        vi.stubEnv('DSH_ACP_MCP_STARTUP_MODE', mode)
        const { agents, policy } = await setup()
        const outcome = deferred()
        const entered = deferred()
        let realFiber: any
        const mcp = {
            name: 'mcp-client',
            async apply(scope: any, config: any) {
                realFiber = scope.fiber
                entered.resolve(config)
                const result = await outcome.promise
                if (result?.error && config.failOnStartupError) throw result.error
            },
        }
        try {
            const creating = agents.create({
                setup: (agentCtx: any) => agentCtx.plugin(mcp, { failOnStartupError: true }),
            })
            const waiting = observe(creating)
            expect(await entered.promise).toMatchObject({ failOnStartupError })
            await nextTurn()
            expect(waiting.state()).toBe('pending')
            outcome.resolve({ error: new Error('MCP unavailable') })
            expect(await waiting.done).toBe(expected)
        } finally {
            outcome.resolve({})
            await realFiber?.dispose()
            await policy.dispose()
        }
    })

    it('restores AgentRegistry methods when the policy unloads', async () => {
        const { agents, policy } = await setup()
        await policy.dispose()
        expect(agents.create.name).toBe('create')
        expect(agents.resume.name).toBe('resume')
        expect(agents[Symbol.for('agentarts.acpMcpStartup.installed') as any]).toBeUndefined()
    })

    it.each([
        { mode: 'invalid', timeout: '1234', pattern: /STARTUP_MODE/ },
        { mode: 'background', timeout: '0', pattern: /STARTUP_TIMEOUT_MS/ },
        { mode: 'background', timeout: 'not-a-number', pattern: /STARTUP_TIMEOUT_MS/ },
    ])('rejects invalid startup options', ({ mode, timeout, pattern }) => {
        vi.stubEnv('DSH_ACP_MCP_STARTUP_MODE', mode)
        vi.stubEnv('DSH_ACP_MCP_STARTUP_TIMEOUT_MS', timeout)
        expect(() => mcpStartup.apply({ provide() {} })).toThrow(pattern)
    })
})
