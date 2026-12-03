// Files streamed to the origin-private file system (OPFS): an export or a backup goes to disk as it is made instead
// of piling up in memory, where a long one does not fit on a phone (docs/12 P2).

import { STAGE, own } from '../lib/stage';

/**
 * The candidate's own folder of the origin-private file system (lib/stage.ts); the live site's is the root itself,
 * whose sweeps look only at their own «export-» and «backup-» files, never into this folder.
 */
export async function opfsRoot(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return STAGE ? root.getDirectoryHandle(STAGE, { create: true }) : root;
}

export interface DiskFile {
  writable: FileSystemWritableFileStream;
  /** The finished file, read from disk (call after the writable is closed). */
  file: () => Promise<File>;
  /** A backup keeps its file while an offer can still read it. */
  release?: () => void;
  /** Gives up the file: its lock goes and nothing more is written. */
  drop: () => void;
}

const heldBackups = new Set<string>();
const deferredBackupRemovals = new Map<string, () => Promise<void>>();
const backupLock = (name: string) => own(`kadr-opfs-backup:${name}`);

function holdBackup(name: string): Promise<() => void> {
  heldBackups.add(name);
  const release = () => {
    heldBackups.delete(name);
    const remove = deferredBackupRemovals.get(name);
    deferredBackupRemovals.delete(name);
    void remove?.();
  };
  if (!navigator.locks) return Promise.resolve(release);
  return new Promise((resolve) => {
    void navigator.locks.request(backupLock(name), () => new Promise<void>((unlock) => {
      resolve(() => { release(); unlock(); });
    })).catch(() => resolve(release));
  });
}

async function removePreviousBackup(root: FileSystemDirectoryHandle, name: string, defer = false): Promise<void> {
  const remove = () => root.removeEntry(name).catch(() => undefined);
  if (heldBackups.has(name)) {
    if (defer) deferredBackupRemovals.set(name, remove);
    return;
  }
  const locks = navigator.locks;
  if (!locks) { await remove(); return; }
  const available = await locks.request(backupLock(name), { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await remove();
    return true;
  });
  // An explicit cleanup should also remove offered backups, once they are released. Don't hold up the caller:
  // a native share sheet may stay open in another tab for an arbitrary amount of time.
  if (!available && defer) void locks.request(backupLock(name), remove).catch(() => undefined);
}

/**
 * A new file, or null where the file system cannot be had (private mode, older browsers).
 * Earlier files with the prefix go first, except backups still in use by a download or share offer.
 */
export async function diskFile(prefix: 'backup' | 'export', ext: string): Promise<DiskFile | null> {
  let release: (() => void) | undefined;
  let writable: FileSystemWritableFileStream | undefined;
  try {
    const root = await opfsRoot();
    for await (const name of root.keys()) {
      if (!name.startsWith(`${prefix}-`)) continue;
      if (prefix === 'backup') await removePreviousBackup(root, name);
      else await root.removeEntry(name).catch(() => undefined);
    }
    const name = prefix === 'backup' ? `backup-${Date.now()}-${crypto.randomUUID()}.${ext}` : `export-${Date.now()}.${ext}`;
    if (prefix === 'backup') release = await holdBackup(name);
    const handle = await root.getFileHandle(name, { create: true });
    if (!('createWritable' in handle)) { release?.(); return null; }
    const stream = await handle.createWritable();
    writable = stream;
    // Some WebKit contexts open the stream but fail on the first write: probe before committing to it.
    await stream.write(new Uint8Array(1));
    await stream.truncate(0);
    return {
      writable: stream,
      file: () => handle.getFile(),
      release,
      drop: () => { release?.(); void stream.abort().catch(() => undefined); },
    };
  } catch {
    release?.();
    void writable?.abort().catch(() => undefined);
    return null;
  }
}

/** Removes the files kept on disk, deferring cleanup of backups still being written or offered. */
export async function clearDiskFiles(prefix?: 'export' | 'backup'): Promise<void> {
  try {
    const root = await opfsRoot();
    const matches = prefix ? (name: string) => name.startsWith(`${prefix}-`) : (name: string) => /^(export|backup)-/.test(name);
    for await (const name of root.keys()) {
      if (!matches(name)) continue;
      if (name.startsWith('backup-')) await removePreviousBackup(root, name, true);
      else await root.removeEntry(name).catch(() => undefined);
    }
  } catch { /* no file system here: nothing was kept on it */ }
}
