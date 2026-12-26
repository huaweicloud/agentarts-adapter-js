import test from 'node:test'
import assert from 'node:assert/strict'

import { applyMonitoringEnv, MONITORING_ENV_KEYS, restoreMonitoringEnv } from '../monitoring.mjs'

function withCleanEnv(run) {
    const previous = Object.fromEntries(MONITORING_ENV_KEYS.map(key => [key, process.env[key]]))
    for (const key of MONITORING_ENV_KEYS) delete process.env[key]
    try { run() } finally { restoreMonitoringEnv(previous) }
}

test('each turn gets its own monitoring values and restoration never leaks them', () => withCleanEnv(() => {
    const first = applyMonitoringEnv({
        AGENTARTS_AGENT_PROJECT_ID: 'project-1', AGENTARTS_USER_ID: 'alice', AGENTARTS_CHANNEL_ID: 'web',
    })
    assert.equal(process.env.AGENTARTS_USER_ID, 'alice')
    assert.equal(process.env.AGENTARTS_CHANNEL_ID, 'web')

    const second = applyMonitoringEnv({ AGENTARTS_USER_ID: 'bob', AGENTARTS_CHANNEL_ID: 'mobile' })
    assert.equal(process.env.AGENTARTS_USER_ID, 'bob')
    assert.equal(process.env.AGENTARTS_CHANNEL_ID, 'mobile')
    assert.equal(process.env.AGENTARTS_AGENT_PROJECT_ID, undefined)

    restoreMonitoringEnv(second)
    assert.equal(process.env.AGENTARTS_USER_ID, 'alice')
    assert.equal(process.env.AGENTARTS_CHANNEL_ID, 'web')
    restoreMonitoringEnv(first)
    assert.equal(process.env.AGENTARTS_USER_ID, undefined)
    assert.equal(process.env.AGENTARTS_AGENT_PROJECT_ID, undefined)
}))
