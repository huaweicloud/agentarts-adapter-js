import { once } from 'node:events'
import { BootstrapState, bootstrapSession } from '../index.mjs'

// Hold a real bootstrap request at an await point until the test kills us.
// The IPC listener must retain the awaited promise, or GC can close the
// SQLite connection while the child is still alive.
const [directory, phase] = process.argv.slice(2)
function pause() {
    const resume = once(process, 'message')
    setImmediate(() => {
        global.gc()
        process.send(phase)
    })
    return resume
}

const services = phase === 'startup' || phase === 'flush'
    ? await (await import('./jsonl-host.mjs')).jsonlHost(directory, phase, pause)
    : {
        state: new BootstrapState(directory),
        agents: { get: () => undefined, create: pause },
        sessions: { get: () => undefined },
        persistence: { stat: async () => phase === 'check' ? pause() : undefined },
    }

await bootstrapSession(services, {
    ...(phase === 'check' ? { v: 2, mode: 'check' } : { v: 1 }),
    sessionId: 'upstream-1',
    cwd: directory,
})
