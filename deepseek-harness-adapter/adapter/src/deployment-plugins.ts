import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RuntimeError } from '@agentarts/harness-dsh-runtime'
import { stringify } from 'yaml'

export interface PluginMount {
    patch: string
    dispose(): Promise<void>
}

// Capture only deployment metadata. Signed URLs must not reach the child environment or its patch.
export function deploymentPluginSetup(value: unknown) {
    if (value == null || (Array.isArray(value) && !value.length)) return
    if (!Array.isArray(value)) throw new Error('agent_metadata.plugin_config: expected an array')
    const plugins = value.map((plugin, index) => {
        if (typeof plugin?.obs_url !== 'string' || !plugin.obs_url.trim()) {
            throw new Error('agent_metadata.plugin_config[' + index + ']: expected obs_url')
        }
        return { obs_url: plugin.obs_url }
    })

    return async (signal: AbortSignal): Promise<PluginMount> => {
        const modulePath = new URL('../../plugins/dsh-agentarts-skill/src/playground.js', import.meta.url)
        const { preparePlaygroundPlugins, PlaygroundSkillError } = await import(modulePath.href)
        const dir = await mkdtemp(join(tmpdir(), 'agentarts-deployment-'))
        const dispose = () => rm(dir, { recursive: true, force: true, maxRetries: 3 })
        try {
            const insert = await preparePlaygroundPlugins(plugins, join(dir, 'plugins'), { signal, deployment: true })
            const patch = join(dir, 'plugins.patch.yml')
            await writeFile(patch, stringify([{ insert }]), { mode: 0o600, signal })
            return { patch, dispose }
        } catch (error) {
            await dispose()
            signal.throwIfAborted()
            const code = error instanceof PlaygroundSkillError
                ? (error as { code: string }).code.replace(/^playground_skill_/, 'deployment_plugin_')
                : 'deployment_plugin_prepare_failed'
            throw new RuntimeError('Could not prepare a deployment plugin', { code, statusCode: 502 })
        }
    }
}
