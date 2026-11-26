import { createAdapterWrapper } from './adapters.js';
import { registerAgentTools } from './agentTools.js';
import { resolveRuntimeOptions } from './protocol.js';

export { saveArchivedThoughtToDrawer, unlockArchivedThoughtFromDrawer } from './archive.js';
export { renderScratchpadNote } from './notes.js';
export { IncrementalContentDecoder } from './decoder.js';
export {
  DEFAULT_THINK_TOOL_NAME,
  DEFAULT_QUICK_REPLY_TOOL_NAME,
  CONTINUATION_TOOL_NAME,
  resolveRuntimeOptions,
} from './protocol.js';
export { createAgentToolDefinitions, registerAgentTools } from './agentTools.js';
export { cleanLeakedHistoryPrefixes, createNoteMemory } from './history.js';
export {
  injectTransportOptions,
  normalizeZeroArgToolSchema,
  modelFacingTools,
} from './transport.js';
export {
  buildContinuousMemoryEnvelope,
  loadOrderedDiaries,
  getCachedDiaries,
  clearDiarySnapshotCache,
} from './memoryEnvelope.js';
export { rewriteDshStream } from './stream.js';
export { streamWithEnvelopeFallback } from './retry.js';

export function attachStructuredScratchpad(ctx, rawOptions = {}) {
  const opts = resolveRuntimeOptions(rawOptions);
  const wrapper = createAdapterWrapper(opts);
  const releases = new Map();
  let disposed = false;

  const patchAll = () => {
    if (disposed) return;
    const adapters = ctx.llm?.adapters;
    if (!(adapters instanceof Map)) return;
    for (const entry of adapters.values()) {
      if (entry?.adapter && !releases.has(entry.adapter)) {
        releases.set(entry.adapter, wrapper.wrapAdapterInstance(entry.adapter));
      }
    }
  };

  let disposeStream;
  let disposeTools;
  let disposeEvents;
  let disposeSession;
  try {
    disposeEvents = ctx.on('session/event', wrapper.observeNoteSessionEvent);
    disposeSession = ctx.on('session/disposed', wrapper.forgetNoteSession);
    disposeTools = registerAgentTools(ctx, opts);
    patchAll();
    disposeStream = ctx.on('llm/stream', async function* (_request, next) {
      patchAll();
      yield* next();
    });
  } catch (error) {
    try {
      disposeEvents?.();
      disposeSession?.();
      disposeTools?.();
    } finally {
      for (const release of releases.values()) release();
    }
    throw error;
  }

  return () => {
    if (disposed) return;
    disposed = true;
    try {
      disposeStream?.();
      disposeEvents?.();
      disposeSession?.();
    } finally {
      try {
        disposeTools?.();
      } finally {
        for (const release of releases.values()) release();
        releases.clear();
      }
    }
  };
}
