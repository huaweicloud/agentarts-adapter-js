import type { Server } from 'node:http'
import type { Socket } from 'node:net'
import { EventStoreRunner } from './event-store.js'
import { AgentArtsRuntimeApp, FileProtocolStorage, PingStatus } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { HarnessRequest, HarnessRunner } from './runner.js'
import { createWsHandler } from './handlers/ws.js'
import { decodeRequest, wsRounds } from './handlers/harness-ws.js'
import { mountManagedChat } from './managed-chat.js'
import { DshRunner } from './dsh.js'
import { HostedProtocolApp } from './hosted-protocol-app.js'
import type { RoundHandle } from './scheduler/run.js'

export function createHarnessApp(runner: HarnessRunner, maxConcurrency: number,
    dispose = () => runner.dispose()) {
    return buildHarnessApp(runner, maxConcurrency, dispose)
}

function buildHarnessApp(runner: HarnessRunner, maxConcurrency: number, dispose: () => Promise<void>,
    runDshWebSocket?: (input: { request: HarnessRequest; header: string | null | undefined }, signal?: AbortSignal) => Promise<RoundHandle>,
    trustedDsh?: DshRunner) {
    let starting = true
    let stopped = false
    let nextAttempt = 0
    async function warmup() {
        starting = true
        try { await runner.start() } finally {
            starting = false
            nextAttempt = Date.now() + 5000
        }
    }
    const options = { maxConcurrency, lifespan: {
        onStartup: warmup,
        async onShutdown() {
            stopped = true
            await dispose()
        },
    } }
    const app = trustedDsh ? new HostedProtocolApp(options, trustedDsh) : new AgentArtsRuntimeApp(options)
    app.ping(() => {
        if (runner.ready) return PingStatus.HEALTHY
        if (stopped) return PingStatus.UNHEALTHY
        if (!starting && Date.now() >= nextAttempt) void warmup().catch(() => {})
        return starting ? PingStatus.INITING : PingStatus.UNHEALTHY
    })
    if (runDshWebSocket) {
        app.websocket(createWsHandler({ run: runDshWebSocket }, app,
            (payload, header) => ({ request: decodeRequest(payload, header), header })))
    } else {
        app.websocket(createWsHandler(wsRounds(runner), app, decodeRequest))
    }
    return app
}

interface HostedConfig { maxConcurrency: number; port: number; host: string | null }

/** Compose the shared runtime before any protocol or listener is started. */
export function prepareHostedHarness(engine: HarnessRunner, config: HostedConfig) {
    const dataPath = process.env.AGENTARTS_EVENT_STORAGE_DIR ?? '.agentarts-events'
    const runner = new EventStoreRunner(engine, new FileProtocolStorage(dataPath))
    let resolveClosed!: () => void
    let rejectClosed!: (error: unknown) => void
    const closed = new Promise<void>((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject })
    void closed.catch(() => {})
    const trustedDsh = engine instanceof DshRunner && process.env.AGENTARTS_PROTOCOL_AUTH_MODE === 'trusted_gateway'
        ? engine : undefined
    const runDshWebSocket = trustedDsh
        ? (input: { request: HarnessRequest; header: string | null | undefined }, signal?: AbortSignal) =>
            trustedDsh.runWebSocketTurn({ ...input, events: runner }, signal)
        : undefined
    const app = buildHarnessApp(runner, config.maxConcurrency, async () => {
        try { await runner.dispose(); resolveClosed() }
        catch (error) { rejectClosed(error); throw error }
    }, runDshWebSocket, trustedDsh)
    if (engine instanceof DshRunner) mountManagedChat(app, engine)
    let main: Server | undefined
    const sockets = new Set<Socket>()
    function trackConnections(server: Server) {
        server.on('connection', socket => {
            sockets.add(socket)
            socket.once('close', () => sockets.delete(socket))
        })
    }
    let shutdown: Promise<void> | undefined

    function listen() {
        if (main || shutdown) throw new Error('The AgentArts HTTP listener has already started or stopped')
        main = app.run(config.host, config.port)
        trackConnections(main)
        return main
    }
    function stop() {
        return shutdown ??= (async () => {
            if (!main) {
                try { await app.shutdown() } finally { await runner.dispose() }
                return
            }
            main.close()
            for (const socket of sockets) socket.destroy()
            // The SDK closes its protocol engines before calling lifespan.onShutdown.
            await closed
        })()
    }
    return { app, runner, listen, stop,
        protocolRunner(trustedGateway: boolean) {
            return trustedGateway && engine instanceof DshRunner
                ? { runTurn: engine.runTrustedProtocolTurn.bind(engine),
                    authenticate: engine.trustedProtocolPrincipal.bind(engine),
                    checkStorage: engine.assertProtocolAdmission.bind(engine) } : runner
        },
    }
}
