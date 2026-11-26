import {
  injectTransportOptions,
  prepareNoteHistory,
  registeredContinuationToolName,
  modelFacingTools,
} from './transport.js';
import { streamWithEnvelopeFallback } from './retry.js';
import { createNoteMemory } from './history.js';
import { resolveRuntimeOptions } from './protocol.js';

const WRAPPED_ADAPTERS = new WeakMap();
const RAW_DISPATCH = Symbol('structured-scratchpad-raw-dispatch');

export function createAdapterWrapper(rawOptions = {}) {
  const opts = resolveRuntimeOptions(rawOptions);
  const noteMemory = createNoteMemory(opts.drawerPath);
  let memoryOwners = 0;

  return {
    noteMemory,
    observeNoteSessionEvent(session, event) {
      noteMemory.observe(session, event);
    },
    forgetNoteSession(session) {
      if (session?.id) noteMemory.clear(session.id);
    },
    wrapAdapterInstance(adapter) {
      if (!adapter || typeof adapter !== 'object') return () => {};
      let record = WRAPPED_ADAPTERS.get(adapter);
      if (!record) {
        memoryOwners++;
        record = {
          users: 0,
          originals: new Map(),
          wrappers: new Map(),
          dispatchToken: Symbol('adapter'),
        };
        const wrapStream =
          (original, providerHint = '') =>
          function (options) {
            if (!record.users || options?.[RAW_DISPATCH] === record.dispatchToken) return original(options);
            const prov = providerHint || options?.provider || '';
            const scope = noteMemory.scope(options?.sessionId);
            const injected = injectTransportOptions(options, true, prov, noteMemory, opts);
            const dispatch = request =>
              original(request && typeof request === 'object' ? { ...request, [RAW_DISPATCH]: record.dispatchToken } : request);
            return injected
              ? streamWithEnvelopeFallback(dispatch, injected, prov, {
                  continuationToolName: registeredContinuationToolName(options),
                  signal: options?.signal,
                  noteMemory,
                  runtimeOptions: opts,
                  onArchivedNote: note => noteMemory.remember(options.sessionId, note, scope),
                })
              : dispatch(
                  options && typeof options === 'object'
                    ? {
                        ...options,
                        ...(Array.isArray(options.tools)
                          ? { tools: modelFacingTools(options.tools, { zeroArgSchemaFix: opts.zeroArgSchemaFix }) }
                          : {}),
                        ...(Array.isArray(options.messages) ? { messages: prepareNoteHistory(options, noteMemory, opts) } : {}),
                      }
                    : options,
                );
          };
        if (typeof adapter.prepareCall === 'function') {
          const original = adapter.prepareCall;
          record.originals.set('prepareCall', original);
          record.wrappers.set('prepareCall', async function (provider, model, signal) {
            const prepared = await original.call(this, provider, model, signal);
            if (!prepared || typeof prepared.stream !== 'function') return prepared;
            const wrapped = Object.create(prepared);
            Object.defineProperty(wrapped, 'stream', {
              value: wrapStream(prepared.stream.bind(prepared), provider),
              configurable: true,
              writable: true,
            });
            return wrapped;
          });
        }
        if (typeof adapter.stream === 'function') {
          record.originals.set('stream', adapter.stream);
          record.wrappers.set('stream', wrapStream(adapter.stream.bind(adapter)));
        }
        for (const [key, wrapper] of record.wrappers) adapter[key] = wrapper;
        WRAPPED_ADAPTERS.set(adapter, record);
      }
      record.users += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--record.users) return;
        for (const [key, original] of record.originals) {
          if (adapter[key] === record.wrappers.get(key)) adapter[key] = original;
        }
        WRAPPED_ADAPTERS.delete(adapter);
        if (--memoryOwners === 0) noteMemory.clear();
      };
    },
  };
}
