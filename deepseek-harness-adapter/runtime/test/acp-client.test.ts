import { mkdtempSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AcpClient } from '../src/acp-client.js'
import * as childStderr from '../plugins/child-stderr.mjs'

const fixture = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
const pipeFixture = fileURLToPath(new URL('./fixtures/stderr-pipe-child.mjs', import.meta.url))
const dirs: string[] = []

function client(forwardStderr?: boolean): AcpClient {
    const cwd = mkdtempSync(path.join(os.tmpdir(), 'acp-stderr-test-'))
    dirs.push(cwd)
    return new AcpClient({
        command: process.execPath,
        args: [fixture],
        cwd,
        env: {
            PATH: process.env.PATH ?? '',
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            FAKE_ACP_STDERR: 'fixture MCP connection failed\n',
        },
        requestTimeoutMs: 2000,
        ...(forwardStderr === undefined ? {} : { forwardStderr }),
    })
}

async function runWithClosedStderrPipe(mode: 'acp' | 'logger' | 'bridge'): Promise<string> {
    const child = spawn(process.execPath, [pipeFixture, mode], {
        stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    let errors = ''
    let closed = false
    child.stdout.on('data', (chunk) => {
        output += String(chunk)
        if (!closed && output.includes('ready\n')) {
            closed = true
            child.stderr.destroy()
        }
    })
    child.stderr.on('error', () => undefined)
    child.stderr.on('data', chunk => { errors += String(chunk) })
    const timer = setTimeout(() => { child.kill() }, 5000)
    try {
        const code = await new Promise<number | null>((resolve, reject) => {
            child.once('error', reject)
            child.once('exit', (value) => { resolve(value) })
        })
        expect(code, `stdout=${output}; stderr=${errors}`).toBe(0)
        const marker = mode === 'acp' ? 'acp-ok\n' : mode === 'logger' ? 'logger-ok\n' : 'bridge-ok\n'
        expect(output).toContain(marker)
        return output
    } finally {
        clearTimeout(timer)
        if (child.exitCode === null && child.signalCode === null) child.kill()
    }
}

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('ACP child stderr', () => {
    it.each([
        { forward: undefined, visible: false, label: 'capture by default' },
        { forward: false, visible: false, label: 'capture explicitly' },
        { forward: true, visible: true, label: 'forward explicitly' },
    ])('$label while retaining the diagnostic tail and stdout protocol', async ({ forward, visible }) => {
        const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const child = client(forward)
        try {
            await child.start()
            expect(await child.initialize()).toMatchObject({ protocolVersion: 1 })
            await vi.waitFor(() => { expect(child.stderr).toBe('fixture MCP connection failed\n') })
            const forwarded = write.mock.calls.map(call => String(call[0])).join('')
            expect(forwarded.includes('[dsh-acp] fixture MCP connection failed\n')).toBe(visible)
        } finally {
            await child.dispose()
        }
    })

    it('reuses the process-level stderr guard across client recreation', async () => {
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const first = client(true)
        await first.start()
        await first.initialize()
        await first.dispose()
        const listeners = process.stderr.listenerCount('error')
        const second = client(true)
        try {
            await second.start()
            await second.initialize()
            expect(process.stderr.listenerCount('error')).toBe(listeners)
        } finally {
            await second.dispose()
        }
    })

    it('does not fail ACP message handling when the parent stderr is closed', async () => {
        vi.spyOn(process.stderr, 'write').mockImplementation(() => { throw new Error('stderr closed') })
        const child = client(true)
        try {
            await child.start()
            expect(await child.initialize()).toMatchObject({ protocolVersion: 1 })
            await vi.waitFor(() => { expect(child.stderr).toContain('fixture MCP connection failed') })
        } finally {
            await child.dispose()
        }
    })

    it.each(['acp', 'logger', 'bridge'] as const)('survives a real closed stderr pipe in %s mode', async (mode) => {
        await runWithClosedStderrPipe(mode)
    })
})

describe('DSH child logger forwarding', () => {
    it.each([
        { mode: 'capture', visible: false },
        { mode: 'forward', visible: true },
    ])('$mode controls the real Cordis logger exporter', async ({ mode, visible }) => {
        vi.stubEnv('DSH_ACP_CHILD_STDERR', mode)
        const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const ctx = new Context()
        const plugin = ctx.plugin(childStderr)
        try {
            await plugin
            ctx.logger('mcp-client').warn('connection failed')
            const output = write.mock.calls.map(call => String(call[0])).join('')
            expect(output.includes('[mcp-client] warn: connection failed\n')).toBe(visible)
        } finally {
            await plugin.dispose()
        }
    })

    it('stops exporting after the forwarding plugin unloads', async () => {
        vi.stubEnv('DSH_ACP_CHILD_STDERR', 'forward')
        const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        const ctx = new Context()
        const plugin = ctx.plugin(childStderr)
        await plugin
        await plugin.dispose()
        ctx.logger('mcp-client').warn('after unload')
        expect(write.mock.calls.map(call => String(call[0])).join('')).not.toContain('after unload')
    })
})
