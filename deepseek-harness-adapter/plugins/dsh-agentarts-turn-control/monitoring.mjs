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

// Process-wide instrumentation can share a lease only for identical contexts.
// Empty contexts participate too. A queued writer cannot be bypassed by new readers.
export function createMonitoringGate() {
    const queue = new Set()
    let active, previous, holders = 0
    function drain() {
        for (const waiter of queue) {
            if (holders && active !== waiter.key) break
            queue.delete(waiter)
            waiter.signal.removeEventListener('abort', waiter.cancel)
            if (!holders) {
                active = waiter.key
                previous = applyMonitoringEnv(waiter.values)
            }
            holders++
            waiter.resolve(() => {
                if (--holders) return
                restoreMonitoringEnv(previous)
                previous = active = undefined
                drain()
            })
        }
    }
    return (values, signal) => new Promise((resolve, reject) => {
        signal.throwIfAborted()
        const key = JSON.stringify(MONITORING_ENV_KEYS.map(name =>
            typeof values?.[name] === 'string' ? values[name].trim() : ''))
        const waiter = { key, values, resolve, signal, cancel() {
            queue.delete(waiter)
            reject(signal.reason)
            drain()
        } }
        queue.add(waiter)
        signal.addEventListener('abort', waiter.cancel, { once: true })
        drain()
    })
}

/** Restore the process environment captured before a turn. */
export function restoreMonitoringEnv(previous) {
    if (!previous) return
    for (const key of MONITORING_ENV_KEYS) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
    }
}
