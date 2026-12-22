/** Per-DSH-session AgentArts code interpreter lifecycle. */

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function withScheme(value) {
  return /^https?:\/\//iu.test(value) ? value : `https://${value}`;
}

export function sanitizeSessionName(value) {
  const cleaned = String(value).replace(/[^a-zA-Z0-9_-]+/gu, '-')
    .replace(/-+/gu, '-').replace(/^[-_]+|[-_]+$/gu, '').slice(0, 128);
  return cleaned === '' ? 'dsh-code-session' : cleaned;
}

export class CodeInterpreterSessionManager {
  constructor(options) {
    const { settings, loadCodeInterpreterClass, logger = null, now = () => Date.now() } = options;
    this.settings = settings;
    this.loadCodeInterpreterClass = loadCodeInterpreterClass;
    this.logger = logger;
    this.now = now;
    this.sessions = new Map();
    this.tails = new Map();
    this.timer = null;
    this.closed = false;
  }

  serialize(key, task) {
    const tail = this.tails.get(key) ?? Promise.resolve();
    const run = tail.then(task, task);
    const settled = run.then(() => undefined, () => undefined);
    this.tails.set(key, settled);
    settled.then(() => {
      // A newer operation may have appended its own tail meanwhile.
      if (this.tails.get(key) === settled) this.tails.delete(key);
    });
    return run;
  }

  assertUsable() {
    if (this.closed) throw new Error('the code interpreter plugin was unloaded');
    if (text(this.settings.interpreterName) === '') {
      throw new Error('no code interpreter resource is configured');
    }
    if (text(this.settings.dataEndpoint) === '') {
      throw new Error('no code interpreter data-plane endpoint is configured');
    }
    if ((this.settings.authType ?? 'API_KEY') === 'API_KEY' && text(this.settings.apiKey) === '') {
      throw new Error(
        'AgentArts code interpreter API_KEY authentication requires a resolved API key',
      );
    }
  }

  async newClient() {
    const Class = await this.loadCodeInterpreterClass();
    // SDK convenience methods (executeCode/uploadFile/downloadFile) read this
    // variable when their optional apiKey argument is absent. One DSH child has
    // one assembled interpreter configuration, so the process value is coherent.
    if ((this.settings.authType ?? 'API_KEY') === 'API_KEY' && this.settings.apiKey) {
      process.env.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY = this.settings.apiKey;
    }
    return new Class(
      this.settings.region ?? null,
      withScheme(text(this.settings.dataEndpoint)),
      this.settings.authType ?? 'API_KEY',
      this.settings.verifySsl ?? true,
    );
  }

  idleTimeoutFor(record) {
    const sessionTimeoutMs = record.sessionTimeout * 1000;
    return this.settings.idleTtlMs === undefined || this.settings.idleTtlMs === null
      ? sessionTimeoutMs
      : Math.min(this.settings.idleTtlMs, sessionTimeoutMs);
  }

  async startLocked(key, options = {}) {
    const existing = this.sessions.get(key);
    if (existing !== undefined) {
      existing.lastUsedAt = this.now();
      const timeoutChanged = options.sessionTimeout !== undefined &&
        options.sessionTimeout !== existing.sessionTimeout;
      return {
        session_id: existing.sessionId,
        session_timeout: existing.sessionTimeout,
        local_idle_ttl_ms: this.idleTimeoutFor(existing),
        reused: true,
        ...(timeoutChanged ? { requested_timeout_ignored: true, timeout_change_requires_restart: true } : {}),
      };
    }
    this.assertUsable();
    const sessionTimeout = options.sessionTimeout ?? this.settings.sessionTimeout;
    const client = await this.newClient();
    const sessionName = sanitizeSessionName(this.settings.sessionName || `dsh-${key}`);
    const result = await client.startSession(
      this.settings.interpreterName,
      sessionName,
      this.settings.apiKey ?? null,
      sessionTimeout,
    );
    const sessionId = typeof result === 'string' ? result : text(result?.session_id);
    if (!/^[a-zA-Z0-9_-]{1,256}$/u.test(sessionId)) {
      await client.stopSession(this.settings.apiKey ?? null).catch(() => {});
      throw new Error('the code interpreter service returned an invalid session id');
    }
    if (this.closed) {
      await client.stopSession(this.settings.apiKey ?? null).catch(() => {});
      throw new Error('the code interpreter plugin was unloaded');
    }
    const record = { client, sessionId, sessionName, sessionTimeout, lastUsedAt: this.now() };
    this.sessions.set(key, record);
    return {
      session_id: sessionId,
      session_name: sessionName,
      session_timeout: sessionTimeout,
      local_idle_ttl_ms: this.idleTimeoutFor({ sessionTimeout }),
      reused: false,
    };
  }

  async start(key, options = {}) {
    return this.serialize(key, () => this.startLocked(key, options));
  }

  async invoke(key, operation) {
    return this.serialize(key, async () => {
      if (!this.sessions.has(key)) await this.startLocked(key);
      const record = this.sessions.get(key);
      const result = await operation(record.client, record);
      record.lastUsedAt = this.now();
      return result;
    });
  }

  async status(key) {
    return this.serialize(key, async () => {
      const record = this.sessions.get(key);
      if (record === undefined) return null;
      const result = await record.client.getSession(
        this.settings.interpreterName, record.sessionId, this.settings.apiKey ?? null,
      );
      record.lastUsedAt = this.now();
      return result;
    });
  }

  async stopLocked(key) {
    const record = this.sessions.get(key);
    if (record === undefined) return false;
    await record.client.stopSession(this.settings.apiKey ?? null);
    // Keep the record on failure so an explicit retry or a later idle sweep can
    // release the cloud sandbox instead of silently relying on session_timeout.
    this.sessions.delete(key);
    return true;
  }

  async stop(key) {
    return this.serialize(key, () => this.stopLocked(key));
  }

  async stopIfIdle(key, observedLastUsedAt) {
    return this.serialize(key, async () => {
      const record = this.sessions.get(key);
      // The operation that reused this session may have completed while the
      // sweeper was waiting for another sandbox to stop.
      if (record === undefined || record.lastUsedAt !== observedLastUsedAt) return false;
      return this.stopLocked(key);
    });
  }

  startIdleSweeper(intervalMs = 60_000) {
    if (this.timer === null) {
      this.timer = setInterval(() => {
        const now = this.now();
        const stale = [...this.sessions.entries()]
          .filter(([, record]) => now - record.lastUsedAt >= this.idleTimeoutFor(record))
          .map(([key, record]) => [key, record.lastUsedAt]);
        Promise.allSettled(stale.map(([key, lastUsedAt]) => this.stopIfIdle(key, lastUsedAt))).then((results) => {
          for (const result of results) {
            if (result.status === 'rejected') {
              this.logger?.warn?.(`idle code interpreter stop failed: ${result.reason}`);
            }
          }
        });
      }, Math.max(5_000, intervalMs));
      this.timer.unref?.();
    }
    return () => this.close();
  }

  async close() {
    this.closed = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const records = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(records.map(async (record) => {
      try {
        await record.client.stopSession(this.settings.apiKey ?? null);
      } catch (error) {
        this.logger?.warn?.(`code interpreter shutdown failed: ${error}`);
      }
    }));
    this.tails.clear();
  }
}
