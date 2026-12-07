import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { buildLaunchSpec } from '../src/launch-spec.js'
import { ENV_SESSION_ID, ENV_EVENT_ID, ENV_ATTEMPT, ENV_RECALL_RESULT } from
    '@agentarts/harness-dsh-shared'

describe('buildLaunchSpec', () => {
    it('uses the official Headless profile and resumes a successful native session', () => {
        const home = mkdtempSync(join(tmpdir(), 'headless-launch-'))
        vi.stubEnv('DSH_HOME', home)
        vi.stubEnv('AGENT_RUNTIME_TYPE', 'DSH_HEADLESS')
        vi.stubEnv('DSH_CLOUD_PERF', 'stream')
        vi.stubEnv('agent_metadata', JSON.stringify({
            skills_config: { 'skill-id': { name: 'json-processor', description: 'Format JSON', version: '1.0.0' } },
            user_bucket: 'skill-bucket',
        }))
        try {
            const request = { sessionId: 'external', prompt: 'p', eventId: 'e', attempt: 1 }
            const first = buildLaunchSpec(request, '')
            expect(first.args).toEqual(['--profile', 'headless', '--json', '-'])
            expect(JSON.parse(first.env.agent_metadata)).toEqual({
                skills_config: { 'skill-id': { name: 'json-processor', description: 'Format JSON', version: '1.0.0' } },
                user_bucket: 'skill-bucket',
            })
            expect(first.confirmFinal?.({ type: 'final', sessionId: 'native', text: 'answer', reason: { kind: 'done' } })).toMatchObject({ sessionId: 'external' })
            const second = buildLaunchSpec(request, '')
            expect(second.args).toEqual(['--profile', 'headless', '--json', '--session-id', 'native', '-'])
        } finally {
            vi.unstubAllEnvs()
            rmSync(home, { force: true, recursive: true })
        }
    })

    it('命令与参数符合 spawn 契约', () => {
        const spec = buildLaunchSpec(
            { sessionId: 's', prompt: 'p', eventId: 'e', attempt: 1 }, '')
        expect(spec.command).toBe('dsh')
        expect(spec.args).toEqual(['--profile', 'agentrun', '-'])
        expect(spec.encodeStdin('任务')).toBe('任务')
    })

    it('轮次变量注入 env', () => {
        const spec = buildLaunchSpec(
            { sessionId: 's', prompt: 'p', eventId: 'e', attempt: 3 }, '召回')
        expect(spec.env[ENV_SESSION_ID]).toBe('s')
        expect(spec.env[ENV_EVENT_ID]).toBe('e')
        expect(spec.env[ENV_ATTEMPT]).toBe('3')
        expect(spec.env[ENV_RECALL_RESULT]).toBe('召回')
    })

    it('白名单过滤：名单外变量不进子进程', () => {
        process.env.SECRET_TOKEN = 'do-not-leak'
        process.env.DEEPSEEK_API_KEY = 'k'
        process.env.MCP_SEARCH_URL = 'http://mcp'
        const spec = buildLaunchSpec(
            { sessionId: 's', prompt: 'p', eventId: 'e', attempt: 1 }, '')
        expect(spec.env.SECRET_TOKEN).toBeUndefined()
        expect(spec.env.DEEPSEEK_API_KEY).toBe('k')
        expect(spec.env.MCP_SEARCH_URL).toBe('http://mcp')
        delete process.env.SECRET_TOKEN
    })

    it('MCP 凭证变量不进子进程，仅 MCP_*_URL 端点放行', () => {
        process.env.MCP_AUTH_TOKEN = 'secret'
        process.env.MCP_API_KEY = 'secret'
        process.env.MCP_SEARCH_URL = 'http://mcp'
        const spec = buildLaunchSpec(
            { sessionId: 's', prompt: 'p', eventId: 'e', attempt: 1 }, '')
        expect(spec.env.MCP_AUTH_TOKEN).toBeUndefined()
        expect(spec.env.MCP_API_KEY).toBeUndefined()
        expect(spec.env.MCP_SEARCH_URL).toBe('http://mcp')
        delete process.env.MCP_AUTH_TOKEN
        delete process.env.MCP_API_KEY
        delete process.env.MCP_SEARCH_URL
    })

    it('仪器化插件环境变量归一化为小写后按白名单透传', () => {
        process.env.AGENTARTS_AGENTOPS_APM_TOKEN = 'tok'
        process.env.AGENTARTS_AGENTOPS_APM_EXPORTER_ENDPOINT = 'https://apm'
        process.env.AGENT_DOMAIN_ID = 'dom'
        const spec = buildLaunchSpec(
            { sessionId: 's', prompt: 'p', eventId: 'e', attempt: 1 }, '')
        expect(spec.env.agentarts_agentops_apm_token).toBe('tok')
        expect(spec.env.agentarts_agentops_apm_exporter_endpoint).toBe('https://apm')
        expect(spec.env.agent_domain_id).toBe('dom')
        expect(spec.env.AGENTARTS_AGENTOPS_APM_TOKEN).toBeUndefined()
        delete process.env.AGENTARTS_AGENTOPS_APM_TOKEN
        delete process.env.AGENTARTS_AGENTOPS_APM_EXPORTER_ENDPOINT
        delete process.env.AGENT_DOMAIN_ID
    })

    it('知识库变量按前缀透传，未显式导出 token 时回退到 AgentArts 平台密钥', () => {
        const saved = {
            baseUrl: process.env.DSH_KB_BASE_URL,
            token: process.env.DSH_KB_API_TOKEN,
            platformKey: process.env.HUAWEICLOUD_SDK_MEMORY_API_KEY,
        }
        process.env.DSH_KB_BASE_URL = 'https://kb.example'
        delete process.env.DSH_KB_API_TOKEN
        process.env.HUAWEICLOUD_SDK_MEMORY_API_KEY = 'platform-key'
        try {
            const spec = buildLaunchSpec(
                { sessionId: 's', prompt: 'p', eventId: 'e', attempt: 1 }, '')
            expect(spec.env.DSH_KB_BASE_URL).toBe('https://kb.example')
            expect(spec.env.DSH_KB_API_TOKEN).toBe('platform-key')
            // 平台密钥本身不在白名单里，只有派生的知识库 token 进子进程
            expect(spec.env.HUAWEICLOUD_SDK_MEMORY_API_KEY).toBeUndefined()
        } finally {
            if (saved.baseUrl === undefined) delete process.env.DSH_KB_BASE_URL
            else process.env.DSH_KB_BASE_URL = saved.baseUrl
            if (saved.token === undefined) delete process.env.DSH_KB_API_TOKEN
            else process.env.DSH_KB_API_TOKEN = saved.token
            if (saved.platformKey === undefined) delete process.env.HUAWEICLOUD_SDK_MEMORY_API_KEY
            else process.env.HUAWEICLOUD_SDK_MEMORY_API_KEY = saved.platformKey
        }
    })
})
