import { BootstrapState, bootstrapSession } from '../index.mjs'

// Hold a real bootstrap request at an await point until the test kills us.
// Keeping the IPC channel referenced also keeps the pending promise alive.
const [directory, phase] = process.argv.slice(2)
function pause() {
    process.on('message', () => {})
    process.send(phase)
    return new Promise(() => {})
}

await bootstrapSession({
    state: new BootstrapState(directory),
    agents: { get: () => undefined, create: pause },
    sessions: { get: () => undefined },
    persistence: { stat: async () => phase === 'check' ? pause() : undefined },
}, {
    ...(phase === 'check' ? { v: 2, mode: 'check' } : { v: 1 }),
    sessionId: 'upstream-1',
    cwd: directory,
})
