/** Request-scoped monitoring environment shared with the instrumentation bundle. */
export const MONITORING_ENV_KEYS = Object.freeze([
    'AGENTARTS_AGENT_PROJECT_ID',
    'AGENTARTS_WORKSPACE_ID',
    'AGENTARTS_USER_ID',
    'AGENTARTS_CHANNEL_ID',
])

/**
 * Install one turn's monitoring values and return the previous values for restore.
 * Missing values delete the previous turn's value instead of leaking it forward.
 */
export function applyMonitoringEnv(values) {
    const previous = {}
    for (const key of MONITORING_ENV_KEYS) {
        previous[key] = process.env[key]
        const value = values?.[key]
        if (typeof value === 'string' && value.trim() !== '') process.env[key] = value.trim()
        else delete process.env[key]
    }
    return previous
}

/** Restore the process environment captured before a turn. */
export function restoreMonitoringEnv(previous) {
    if (!previous) return
    for (const key of MONITORING_ENV_KEYS) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
    }
}
