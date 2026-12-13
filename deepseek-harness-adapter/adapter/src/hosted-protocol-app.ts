import { AgentArtsRuntimeApp, type RuntimeHttpProtocol, type RuntimeProtocol } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { DshRunner } from './dsh.js'

/** Keep an admitted identity in scope until the protocol finishes its asynchronous work. */
export class HostedProtocolApp extends AgentArtsRuntimeApp {
    constructor(options: ConstructorParameters<typeof AgentArtsRuntimeApp>[0], private readonly runner: DshRunner) {
        super(options)
    }

    override registerProtocol(protocol: RuntimeProtocol) {
        if (protocol.authentication?.protocol !== 'ag-ui') return super.registerProtocol(protocol)
        const namespace = 'agui:' + protocol.routes[0]?.path
        return super.registerProtocol({
            ...protocol,
            handle: (request, host) => request.method === 'OPTIONS'
                ? protocol.handle(request, host)
                : this.runner.withProtocolAdmission(request.signal, namespace, () => protocol.handle(request, host)),
        })
    }

    override registerHttpProtocol(protocol: RuntimeHttpProtocol) {
        if (protocol.authentication?.protocol !== 'a2a-http') return super.registerHttpProtocol(protocol)
        return super.registerHttpProtocol({
            ...protocol,
            handleHttp: async (request, response) => {
                const path = request.url?.split('?', 1)[0]
                const discovery = request.method === 'GET' && path === protocol.routes[0]?.path
                if (request.method === 'OPTIONS' || discovery) return protocol.handleHttp(request, response)
                const controller = new AbortController()
                const abort = () => controller.abort()
                request.once('aborted', abort)
                response.once('close', abort)
                try {
                    if (request.aborted || response.destroyed) return
                    await this.runner.withProtocolAdmission(controller.signal, 'a2a:agent', () => {
                        if (!controller.signal.aborted) return protocol.handleHttp(request, response)
                    })
                } finally {
                    request.off('aborted', abort)
                    response.off('close', abort)
                }
            },
        })
    }
}
