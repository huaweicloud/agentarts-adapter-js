/** Storage helpers: preserve the raw map, derive only a read-only mount catalog. */

import { posix } from 'node:path';

const MOUNT_SOURCES = ['obs_bucket', 'sfs_turbo'];

/**
 * Extract usable local mount roots without rewriting storage_config. Unknown
 * extension keys and malformed entries stay in the raw map but do not activate
 * local-mount mode.
 */
export function extractMounts(storageConfig) {
  if (storageConfig === null || typeof storageConfig !== 'object' || Array.isArray(storageConfig)) {
    return [];
  }
  const mounts = [];
  for (const source of MOUNT_SOURCES) {
    const entries = storageConfig[source];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const mountPath = typeof entry.mount_path === 'string' ? entry.mount_path.trim() : '';
      if (mountPath === '' || !mountPath.startsWith('/')) continue;
      mounts.push({
        source,
        mount_path: mountPath,
        read_only: typeof entry.read_only === 'boolean' ? entry.read_only : null,
      });
    }
  }
  return mounts;
}

export function hasLocalMounts(settings) {
  return Array.isArray(settings.mounts) && settings.mounts.length > 0;
}

/** File RPC mode is deliberately scoped to the SDK's temporary-file root. */
export function resolveHomeUserPath(value) {
  const resolved = posix.resolve('/home/user', value);
  if (resolved !== '/home/user' && !resolved.startsWith('/home/user/')) {
    throw new Error('without local mounts, file operations must stay under /home/user');
  }
  return resolved;
}
