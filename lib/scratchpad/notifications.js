import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function triggerLocalTtsNotification(text, ttsScript = '') {
  try {
    if (!ttsScript || !text || typeof text !== 'string' || !fs.existsSync(ttsScript)) return false;
    const child = spawn(process.execPath, [ttsScript, text.trim()], {
      cwd: path.dirname(ttsScript),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
