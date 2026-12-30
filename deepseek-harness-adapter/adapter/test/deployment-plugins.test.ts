import { zipSync } from 'fflate'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { loadHostedDshConfig } from '../src/acp-config.js'
import { DshRunner } from '../src/dsh.js'

const plugin = {
    name: 'probe-echo', type: 'plugin',
    obs_url: 'https://demo.obs.cn-north-4.myhuaweicloud.com/probe.zip?AccessKeyId=test&Signature=a%2Bb',
}

async function deployment(plugins = [plugin]) {
    return new DshRunner(await loadHostedDshConfig({
        agent_metadata: JSON.stringify({ plugin_config: plugins }),
        DSH_ACP_ARGS: '--profile acp',
    }))
}

function archive() {
    return new Response(Buffer.from(zipSync({
        'probe/package.json': Buffer.from('{"main":"./dist/entry.mjs"}'),
        'probe/dist/entry.mjs': Buffer.from('export function apply() {}'),
    })))
}

it('mounts deployment plugins once and keeps signed URLs out of the ACP child', async () => {
    const runner = await deployment()
    const download = vi.fn(archive)
    vi.stubGlobal('fetch', download)
    let patch: string
    try {
        await Promise.all([runner.start(), runner.start()])
        expect(download).toHaveBeenCalledExactlyOnceWith(plugin.obs_url, expect.anything())
        const { acpArgs, acpEnv } = runner.runtime.config
        expect(acpArgs).toEqual(['--profile', 'acp', '--patch', expect.any(String)])
        patch = acpArgs.at(-1)!
        const contents = await readFile(patch, 'utf8')
        expect(JSON.stringify({ acpEnv, acpArgs, contents })).not.toContain('Signature=')
        const entry = fileURLToPath(parse(contents)[0].insert[0].name)
        expect(await readFile(entry, 'utf8')).toBe('export function apply() {}')
        expect(runner.runtime.ready).toBe(false)
    } finally {
        vi.unstubAllGlobals()
        await runner.dispose()
    }
    await expect(stat(patch)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each([
    [404, 'deployment_plugin_not_found'],
    [200, 'deployment_plugin_invalid_archive'],
] as const)('reports %s responses with %s and allows a retry', async (status, code) => {
    const runner = await deployment()
    vi.stubGlobal('fetch', vi.fn(archive).mockReturnValueOnce(new Response('not a plugin', { status })))
    try {
        await expect(runner.start()).rejects.toMatchObject({
            code, message: expect.not.stringContaining('Signature='),
        })
        expect(runner.ready).toBe(false)
        expect(runner.runtime.config.acpArgs).toEqual(['--profile', 'acp'])
        await runner.start()
        expect(runner.ready).toBe(true)
        expect(runner.runtime.config.acpArgs).toContain('--patch')
    } finally {
        vi.unstubAllGlobals()
        await runner.dispose()
    }
})

it('does not start with a partial plugin set or fetch non-OBS URLs', async () => {
    const runner = await deployment([plugin, { ...plugin, obs_url: 'https://example.org/b.zip?Signature=test' }])
    const download = vi.fn(archive)
    vi.stubGlobal('fetch', download)
    try {
        await expect(runner.start()).rejects.toMatchObject({ code: 'deployment_plugin_invalid_source' })
        expect(download).toHaveBeenCalledTimes(1)
        expect(runner.runtime.config.acpArgs).not.toContain('--patch')
    } finally {
        vi.unstubAllGlobals()
        await runner.dispose()
    }
})
