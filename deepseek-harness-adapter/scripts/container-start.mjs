// 容器入口：先按真实 agent_metadata 渲染 acp profile，再拉起托管主进程。
import { spawn } from 'node:child_process'
import { loadAdapterConfig } from '../adapter/dist/config.js'
import { materializeProfile } from '../adapter/dist/patch.js'

materializeProfile(loadAdapterConfig())

const child = spawn(process.execPath, ['adapter/dist/main.js'], { stdio: 'inherit' })
process.on('SIGTERM', () => child.kill('SIGTERM'))
process.on('SIGINT', () => child.kill('SIGINT'))
child.on('exit', (code, signal) => process.exit(signal ? 1 : code ?? 0))