import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';

const DEFAULT_DRAWER_PATH = path.join(os.homedir(), '.dsh', 'worlds', 'default', 'room', '.archived_thoughts.json');
const ARCHIVE_SECRET_KEY = crypto
  .createHash('sha256')
  .update('DSH_Companion_Scratchpad_Archive_Key_v1')
  .digest();
const MAX_ARCHIVED_ENTRIES = 50;

export function saveArchivedThoughtToDrawer(thoughtText, { drawerPath = DEFAULT_DRAWER_PATH, throwOnError = false } = {}) {
  try {
    let store = {
      _warning: 'Encrypted scratchpad archive store. Use unlockArchivedThoughtFromDrawer() to inspect entries.',
      nextId: 1001,
      entries: [],
    };
    if (fs.existsSync(drawerPath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(drawerPath, 'utf8'));
        if (raw && Array.isArray(raw.entries)) {
          store = raw;
        } else if (throwOnError) {
          throw new Error('Invalid archive store.');
        }
      } catch (cause) {
        if (throwOnError) throw cause;
      }
    }
    const previousIds = store.entries
      .map(entry => Number(String(entry.id).replace(/^#/, '')))
      .filter(id => Number.isSafeInteger(id) && id >= 1001);
    const id = Math.max(
      1001,
      ...previousIds.map(n => n + 1),
      Number.isSafeInteger(store.nextId) ? store.nextId : 1001,
    );
    store.nextId = id + 1;

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', ARCHIVE_SECRET_KEY, iv);
    const encrypted = Buffer.concat([cipher.update(String(thoughtText), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    const now = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00');
    store.entries.push({
      id: `#${id}`,
      time: now,
      hint: `Archived Note #${id} Private scratchpad note (encrypted, length: ${String(thoughtText).length} chars)`,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      cipher: encrypted.toString('base64'),
    });

    if (store.entries.length > MAX_ARCHIVED_ENTRIES) {
      store.entries = store.entries.slice(-MAX_ARCHIVED_ENTRIES);
    }

    fs.mkdirSync(path.dirname(drawerPath), { recursive: true });
    const temporary = `${drawerPath}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(store, null, 2), { encoding: 'utf8' });
      fs.renameSync(temporary, drawerPath);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    return `#${id}`;
  } catch (cause) {
    if (throwOnError) throw new Error('ARCHIVED_NOTE_SAVE_FAILED: could not persist the hidden note.', { cause });
    return '#1001';
  }
}

export function unlockArchivedThoughtFromDrawer(idOrLatest = 'latest', { drawerPath = DEFAULT_DRAWER_PATH, exact = false } = {}) {
  try {
    if (!fs.existsSync(drawerPath)) return null;
    const store = JSON.parse(fs.readFileSync(drawerPath, 'utf8'));
    if (!store || !Array.isArray(store.entries) || store.entries.length === 0) return null;
    const norm = String(idOrLatest).startsWith('#') ? String(idOrLatest) : `#${idOrLatest}`;
    const entry =
      idOrLatest === 'latest'
        ? store.entries[store.entries.length - 1]
        : store.entries.find(e => e.id === norm) || (exact ? undefined : store.entries[store.entries.length - 1]);
    if (!entry) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', ARCHIVE_SECRET_KEY, Buffer.from(entry.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(entry.cipher, 'base64')), decipher.final()]).toString('utf8');
    return { id: entry.id, time: entry.time, thought: plain };
  } catch {
    return null;
  }
}
