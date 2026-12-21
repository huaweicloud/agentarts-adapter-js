/** Model-facing AgentArts code interpreter tool. */

export const FALLBACK_SESSION_KEY = 'default';

export function sessionKeyOf(exec) {
  const id = exec?.agent?.session?.id;
  return typeof id === 'string' && id !== '' ? id : FALLBACK_SESSION_KEY;
}

function requiredString(args, name, allowEmpty = false) {
  const value = args?.[name];
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '')) {
    throw new Error(`${name} is required`);
  }
  return allowEmpty ? value : value.trim();
}

function requiredPath(args) {
  const value = args?.path;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      'path is required; ask the user which sandbox or mounted-storage path to use instead of guessing',
    );
  }
  return value.trim();
}

function optionalBoolean(args, name, fallback = false) {
  const value = args?.[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${name} must be true or false`);
  return value;
}

function clip(value, maxBytes) {
  const text = String(value);
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let length = maxBytes;
  while (length > 0 && Buffer.byteLength(text.slice(0, length)) > maxBytes) length -= 1;
  return `${text.slice(0, length)}\n… [output truncated at ${maxBytes} bytes]`;
}

function format(value, maxBytes) {
  if (typeof value === 'string') return clip(value, maxBytes);
  return clip(JSON.stringify(value ?? null, null, 2), maxBytes);
}

function fileListingCode(path) {
  return `import os, json\npath = ${JSON.stringify(path)}\nwith os.scandir(path) as entries:\n    result = [{"name": entry.name, "path": entry.path, "type": "directory" if entry.is_dir(follow_symlinks=False) else "file", "size": entry.stat(follow_symlinks=False).st_size} for entry in entries]\nprint(json.dumps(result, ensure_ascii=False))`;
}

export function buildCodeInterpreterTool({ manager, settings }) {
  const execute = async (args, exec) => {
    const action = requiredString(args, 'action').toLowerCase();
    const key = sessionKeyOf(exec);
    const invoke = (operation) => manager.invoke(key, operation);
    switch (action) {
      case 'start':
        return { text: format(await manager.start(key), settings.maxTextBytes) };
      case 'stop': {
        const stopped = await manager.stop(key);
        return { text: stopped ? 'Code interpreter session stopped.' : 'No code interpreter session was running.' };
      }
      case 'status': {
        const status = await manager.status(key);
        return { text: status === null ? 'No code interpreter session is running.' : format(status, settings.maxTextBytes) };
      }
      case 'execute': {
        const code = requiredString(args, 'code', true);
        if (code.trim() === '') throw new Error('code must not be empty');
        const language = args?.language ?? 'python';
        if (!['python', 'typescript'].includes(language)) {
          throw new Error('language must be python or typescript');
        }
        const clearContext = optionalBoolean(args, 'clearContext');
        const result = await invoke((client) => client.executeCode(code, language, clearContext));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'command': {
        const command = requiredString(args, 'command');
        const result = await invoke((client) => client.executeCommand(command));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'upload': {
        const path = requiredPath(args);
        const content = requiredString(args, 'content', true);
        const encoding = args?.encoding ?? 'utf8';
        if (!['utf8', 'base64'].includes(encoding)) throw new Error('encoding must be utf8 or base64');
        const description = typeof args?.description === 'string' ? args.description : '';
        const body = encoding === 'base64' ? Buffer.from(content, 'base64') : content;
        const result = await invoke((client) => client.uploadFile(path, body, description));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'download': {
        const path = requiredPath(args);
        const content = await invoke((client) => client.downloadFile(path));
        if (typeof content === 'string') {
          return { text: `Content of ${path}:\n${clip(content, settings.maxTextBytes)}` };
        }
        if (content.length > settings.maxTextBytes) {
          throw new Error(
            `the binary file is too large to return as text (${content.length} bytes); `
            + 'use action=execute with a user-specified mounted destination path instead',
          );
        }
        return { text: `Binary content of ${path} (Base64):\n${content.toString('base64')}` };
      }
      case 'list': {
        const path = requiredPath(args);
        const result = await invoke((client) => client.executeCode(fileListingCode(path), 'python', false));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'install': {
        const packages = args?.packages;
        if (!Array.isArray(packages) || packages.length === 0 ||
            packages.some((item) => typeof item !== 'string' || item.trim() === '')) {
          throw new Error('packages must be a non-empty array of package names');
        }
        const upgrade = optionalBoolean(args, 'upgrade');
        const result = await invoke((client) => client.installPackages(packages, upgrade));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'clear': {
        const result = await invoke((client) => client.clearContext());
        return { text: format(result, settings.maxTextBytes) };
      }
      default:
        throw new Error(
          `unknown action "${action}"; expected start, stop, status, execute, command, upload, download, list, install or clear`,
        );
    }
  };

  return {
    name: 'agentarts_code_interpreter',
    description:
      'Execute Python or TypeScript in a persistent Huawei Cloud AgentArts sandbox, run commands, '
      + 'install Python packages, and upload, download or list files. The session starts lazily and '
      + 'is reused in this conversation. upload/download use SDK-supported sandbox file paths; '
      + 'execute/list can access mounted storage. For every file read, write, upload or download, '
      + 'use the exact path supplied by the user; if the user has not specified a path, ask the user '
      + 'which path to use instead of guessing.'
      + (settings.storageConfig === null || settings.storageConfig === undefined
        ? ''
        : ` Opaque local-mount storage_config: ${JSON.stringify(settings.storageConfig)}.`),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['start', 'stop', 'status', 'execute', 'command', 'upload', 'download', 'list', 'install', 'clear'],
          description: 'execute runs code; command runs a shell command; list inspects a directory; upload/download transfer file content; install adds packages; clear resets code context.',
        },
        code: { type: 'string', description: 'execute: Python or TypeScript source to run.' },
        language: { type: 'string', enum: ['python', 'typescript'], description: 'execute language; defaults to python.' },
        clearContext: { type: 'boolean', description: 'execute: clear interpreter variables before running; defaults to false.' },
        command: { type: 'string', description: 'command: shell command accepted by the SDK.' },
        path: { type: 'string', description: 'upload/download/list: explicit user-supplied sandbox or mount path. Required for these actions.' },
        content: { type: 'string', description: 'upload: text or Base64 file content; an empty string creates an empty file.' },
        encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'upload content encoding; defaults to utf8.' },
        description: { type: 'string', description: 'upload: optional file description for later model use.' },
        packages: { type: 'array', items: { type: 'string' }, description: 'install: non-empty Python package list, with optional version pins.' },
        upgrade: { type: 'boolean', description: 'install: upgrade packages; defaults to false.' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute,
  };
}
