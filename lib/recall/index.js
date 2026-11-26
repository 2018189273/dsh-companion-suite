export * from './recallCore.js';
export * from './recallDiary.js';
export * from './recallRuntime.js';

import { existsSync } from 'node:fs';
import { createRecallRuntime } from './recallRuntime.js';

export async function attachStandaloneRecall(ctx, { worldId = 'default', diaryDir = '' } = {}) {
  if (!diaryDir || !existsSync(diaryDir)) return () => {};
  let createUserMessage = null;
  let appendRecord = null;
  try {
    const llmMod = await import('@deepseek-ai/dsh-llm');
    createUserMessage = llmMod.createUserMessage;
  } catch {}
  try {
    const sessionMod = await import('@deepseek-ai/dsh-session');
    appendRecord = sessionMod.appendPluginRecord;
  } catch {}
  if (typeof createUserMessage !== 'function' || typeof appendRecord !== 'function') {
    return () => {};
  }
  const runtime = createRecallRuntime(
    ctx,
    { worldId, diaryDir },
    null,
    {
      included: () => true,
      createUserMessage,
      appendRecord,
    },
  );
  return runtime.start();
}
