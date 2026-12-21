import assert from 'node:assert/strict';
import { test } from 'node:test';

import { apply } from '../index.js';
import { resolveSettings } from '../src/config.js';
import { CodeInterpreterSessionManager } from '../src/session-manager.js';
import { buildCodeInterpreterTool } from '../src/tools.js';

function fakeSdk() {
  const calls = [];
  class FakeCodeInterpreter {
    constructor(...args) { calls.push(['constructor', ...args]); }
    async startSession(...args) { calls.push(['startSession', ...args]); return 'session-1'; }
    async getSession(...args) { calls.push(['getSession', ...args]); return { session_id: 'session-1' }; }
    async stopSession(...args) { calls.push(['stopSession', ...args]); return true; }
    async executeCode(...args) { calls.push(['executeCode', ...args]); return { result: { stdout: 'ok' } }; }
    async executeCommand(...args) { calls.push(['executeCommand', ...args]); return { result: { stdout: 'done' } }; }
    async uploadFile(...args) { calls.push(['uploadFile', ...args]); return { uploaded: true }; }
    async downloadFile(...args) { calls.push(['downloadFile', ...args]); return 'file-content'; }
    async installPackages(...args) { calls.push(['installPackages', ...args]); return { installed: true }; }
    async clearContext(...args) { calls.push(['clearContext', ...args]); return { cleared: true }; }
  }
  return { FakeCodeInterpreter, calls };
}

function configFor(FakeCodeInterpreter, extra = {}) {
  return {
    interpreterName: 'ci-1',
    dataEndpoint: 'ci.example.com',
    authType: 'API_KEY',
    apiKey: 'resolved-key',
    region: 'cn-southwest-2',
    codeInterpreterModule: { CodeInterpreter: FakeCodeInterpreter },
    storageConfig: { obs_bucket: [], extension: { preserved: true } },
    ...extra,
  };
}

function context() {
  const tools = [];
  const disposers = [];
  return {
    tools,
    dispose: async () => { for (const dispose of disposers) await dispose(); },
    ctx: {
      tools: { register: (tool) => { tools.push(tool); return () => tools.splice(tools.indexOf(tool), 1); } },
      effect: (mount) => { disposers.push(mount()); },
    },
  };
}

test('plugin stays inert without a resource', () => {
  const { ctx, tools } = context();
  apply(ctx, {});
  assert.equal(tools.length, 0);
});

test('registered tool really delegates code and file actions to the SDK client', async (t) => {
  const { FakeCodeInterpreter, calls } = fakeSdk();
  const { ctx, tools, dispose } = context();
  t.after(async () => { await dispose(); });
  apply(ctx, configFor(FakeCodeInterpreter));
  assert.equal(tools.length, 1);
  const tool = tools[0];
  assert.equal(tool.name, 'agentarts_code_interpreter');
  assert.match(tool.description, /ask the user/i);
  assert.match(tool.description, /extension.*preserved/i);
  const exec = { agent: { session: { id: 'conversation-1' } } };

  await assert.rejects(tool.execute({ action: 'download' }, exec), /ask the user/);
  assert.equal(calls.some(([name]) => name === 'startSession'), false);

  const [first, second] = await Promise.all([
    tool.execute({ action: 'execute', code: 'print(1)', language: 'python' }, exec),
    tool.execute({ action: 'execute', code: 'print(2)', language: 'python' }, exec),
  ]);
  assert.match(first.text, /ok/);
  assert.match(second.text, /ok/);
  assert.equal(calls.filter(([name]) => name === 'startSession').length, 1);

  await tool.execute({ action: 'command', command: 'pwd' }, exec);
  await tool.execute({ action: 'upload', path: '/home/user/a.txt', content: 'abc' }, exec);
  const downloaded = await tool.execute({ action: 'download', path: '/home/user/a.txt' }, exec);
  assert.match(downloaded.text, /file-content/);
  await tool.execute({ action: 'list', path: '/mnt/obs' }, exec);
  await tool.execute({ action: 'install', packages: ['numpy==2.0.0'], upgrade: true }, exec);
  await tool.execute({ action: 'clear' }, exec);
  await tool.execute({ action: 'status' }, exec);
  const started = await tool.execute({ action: 'start' }, exec);
  assert.match(started.text, /"reused": true/);
  await tool.execute({ action: 'stop' }, exec);

  const constructor = calls.find(([name]) => name === 'constructor');
  assert.deepEqual(constructor, [
    'constructor', 'cn-southwest-2', 'https://ci.example.com', 'API_KEY', true,
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'startSession'), [
    'startSession', 'ci-1', 'dsh-conversation-1', 'resolved-key', 900,
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'uploadFile'), [
    'uploadFile', '/home/user/a.txt', 'abc', '',
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'downloadFile'), [
    'downloadFile', '/home/user/a.txt',
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'installPackages'), [
    'installPackages', ['numpy==2.0.0'], true,
  ]);
  assert.equal(calls.filter(([name]) => name === 'stopSession').length, 1);
});

test('idle cleanup rechecks the session version after waiting for the queue', async () => {
  const { FakeCodeInterpreter, calls } = fakeSdk();
  let clock = 1_000;
  const settings = resolveSettings(configFor(FakeCodeInterpreter), {});
  const manager = new CodeInterpreterSessionManager({
    settings, loadCodeInterpreterClass: async () => FakeCodeInterpreter, now: () => clock,
  });
  await manager.invoke('session', async () => {});
  const observed = manager.sessions.get('session').lastUsedAt;
  clock += 1_000;
  await manager.invoke('session', async () => {});
  assert.equal(await manager.stopIfIdle('session', observed), false);
  assert.equal(calls.filter(([name]) => name === 'stopSession').length, 0);
  assert.equal(await manager.stopIfIdle('session', clock), true);
  assert.equal(calls.filter(([name]) => name === 'stopSession').length, 1);
  await manager.close();
});

test('a failed stop keeps the session record so cleanup can retry', async () => {
  const { FakeCodeInterpreter } = fakeSdk();
  class FlakyStopInterpreter extends FakeCodeInterpreter {
    attempts = 0;
    async stopSession(...args) {
      if (this.attempts++ === 0) throw new Error('temporary stop failure');
      return super.stopSession(...args);
    }
  }
  const manager = new CodeInterpreterSessionManager({
    settings: resolveSettings(configFor(FlakyStopInterpreter), {}),
    loadCodeInterpreterClass: async () => FlakyStopInterpreter,
  });
  await manager.invoke('session', async () => {});
  await assert.rejects(manager.stop('session'), /temporary stop failure/);
  assert.equal(manager.sessions.has('session'), true);
  assert.equal(await manager.stop('session'), true);
  assert.equal(manager.sessions.has('session'), false);
  await manager.close();
});

test('IAM needs no API key and empty storage config remains visible', async (t) => {
  const { FakeCodeInterpreter, calls } = fakeSdk();
  const { ctx, tools, dispose } = context();
  t.after(async () => { await dispose(); });
  apply(ctx, configFor(FakeCodeInterpreter, { authType: 'IAM', apiKey: '', storageConfig: {} }));
  const tool = tools[0];
  assert.match(tool.description, /storage_config: \{\}/);
  await tool.execute({ action: 'execute', code: '1' });
  assert.deepEqual(calls.find(([name]) => name === 'startSession'), [
    'startSession', 'ci-1', 'dsh-default', null, 900,
  ]);
  assert.equal(calls.find(([name]) => name === 'constructor')[3], 'IAM');
});
