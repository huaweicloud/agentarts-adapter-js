// Opt-in real-cloud verification. This file never runs with the unit tests.
import assert from 'node:assert/strict';
import { apply } from '../index.js';

const name = process.env.DSH_AGENTARTS_CODE_INTERPRETER_NAME;
const endpoint = process.env.DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT;
const authType = process.env.DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE ?? 'API_KEY';
const key = process.env.DSH_AGENTARTS_CODE_INTERPRETER_API_KEY ??
  process.env.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY;
if (!name || !endpoint || (authType === 'API_KEY' && !key)) {
  console.log('REAL CLOUD TEST NOT RUN: set DSH_AGENTARTS_CODE_INTERPRETER_NAME, '
    + 'DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT and the API key (or use IAM credentials).');
  process.exit(0);
}

let tool;
let disposePlugin = async () => {};
const disposers = [];
apply({
  tools: { register: (value) => { tool = value; } },
  effect: (mount) => { disposers.push(mount()); },
});
disposePlugin = async () => { for (const dispose of disposers) await dispose(); };
const exec = { agent: { session: { id: `real-integration-${Date.now()}` } } };
const path = `/home/user/dsh-real-integration-${Date.now()}.txt`;
try {
  const executed = await tool.execute({
    action: 'execute', language: 'python', code: 'print("agentarts-real-cloud-ok")',
  }, exec);
  assert.match(executed.text, /agentarts-real-cloud-ok/);
  await tool.execute({ action: 'upload', path, content: 'real-cloud-file-ok' }, exec);
  const downloaded = await tool.execute({ action: 'download', path }, exec);
  assert.match(downloaded.text, /real-cloud-file-ok/);
  await tool.execute({ action: 'list', path: '/home/user' }, exec);
  console.log('REAL CLOUD TEST PASSED: executed Python, uploaded, downloaded and listed a file.');
} finally {
  if (tool) await tool.execute({ action: 'stop' }, exec).catch(() => {});
  await disposePlugin();
}
