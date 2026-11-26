import { randomUUID } from 'node:crypto';
import { IncrementalContentDecoder } from './decoder.js';
import { isOwnTool, CONTINUATION_TOOL_NAME, resolveRuntimeOptions } from './protocol.js';
import { parseQuickReply } from './quickReply.js';
import { triggerLocalTtsNotification } from './notifications.js';

function createSlot(startChunk, onArchivedNote, opts) {
  return {
    status: 'pending',
    decoder: new IncrementalContentDecoder({
      onArchivedNote,
      companionName: opts.companionName,
      drawerPath: opts.drawerPath,
    }),
    emittedText: '',
    argumentsText: '',
    startChunk,
    buffered: [],
  };
}

function completeArguments(raw, fallback) {
  try {
    const value = raw === undefined ? fallback : raw;
    const args = typeof value === 'string' ? JSON.parse(value) : value;
    return args && typeof args === 'object' && !Array.isArray(args) ? args : null;
  } catch {
    return null;
  }
}

/** Publish envelopes and quick replies as assistant text; declared control tools drive the native loop. */
export async function* rewriteDshStream(
  upstream,
  {
    continuationToolName,
    signal,
    onArchivedNote,
    runtimeOptions = {},
    notifyQuickReply,
  } = {},
) {
  const opts = resolveRuntimeOptions(runtimeOptions);
  const speakNotify = notifyQuickReply ?? (msg => triggerLocalTtsNotification(msg, opts.ttsScript));
  const slots = new Map();
  const ownIndices = new Set();
  const quickIndices = new Set();
  const quickReplies = [];
  const inputOrder = new Set();
  const inputTypes = new Map();
  const outputOrder = new Set();
  let maxIndex = -1;
  let realToolCallCount = 0;
  let continueWorking = false;
  let endTurn = false;
  let finished = false;
  let successfulCompletion = false;

  function* identify(slot, index, name) {
    const bare = typeof name === 'string' ? name.slice(name.lastIndexOf(':') + 1) : '';
    if (bare === CONTINUATION_TOOL_NAME) {
      throw new Error(`INTERNAL_CONTROL_TOOL_CALL: the model must use ${opts.quickReplyToolName}, not call the internal control tool.`);
    }
    if (slot.status !== 'pending') return;
    slot.status = bare === opts.quickReplyToolName ? 'quick' : isOwnTool(name) ? 'own' : 'real';
    if (slot.status === 'real') realToolCallCount++;
    else ownIndices.add(index);
    if (slot.status === 'quick') {
      quickIndices.add(index);
      slot.decoder = new IncrementalContentDecoder({ contentKey: 'message', notes: false });
    }
    outputOrder.add(index);
    yield slot.status !== 'real'
      ? { type: 'block-start', index, blockType: 'text' }
      : (slot.startChunk ?? { type: 'block-start', index, blockType: 'tool-call' });
    for (const buffered of slot.buffered) {
      if (slot.status === 'real') yield buffered;
      else yield* decode(slot, index, slot.decoder.feed(buffered.argumentsDelta));
    }
    slot.buffered = [];
  }

  function* decode(slot, index, text) {
    if (!text) return;
    slot.emittedText += text;
    yield { type: 'text-delta', index, text };
  }

  function* finish(chunk) {
    signal?.throwIfAborted();
    const successful = ['stop', 'tool-calls'].includes(chunk.reason?.kind);
    successfulCompletion = successful;
    if (successful && slots.size) {
      if ([...slots.values()].some(slot => slot.status === 'quick')) {
        throw new Error('INCOMPLETE_QUICK_REPLY: cannot decide continuation from unfinished quick reply arguments.');
      }
      throw new Error('INCOMPLETE_RESPONSE: a tool-call stream ended before its name or completed arguments arrived.');
    }
    const closeAfterTools = successful && endTurn && realToolCallCount > 0;
    const relayNeeded = closeAfterTools || (successful && !endTurn && continueWorking && realToolCallCount === 0);
    let relayIndex;
    if (relayNeeded) {
      if (!continuationToolName) {
        throw new Error('CONTINUATION_TOOL_UNAVAILABLE: register the structured scratchpad control tool first.');
      }
      if (slots.size) throw new Error('INCOMPLETE_RESPONSE: refusing to continue an unfinished tool-call stream.');
      relayIndex = maxIndex + 1;
      if (!Number.isSafeInteger(relayIndex)) throw new Error('No safe stream index remains for the continuation tool.');
      const id = `call_ss_${randomUUID()}`;
      const argumentsText = closeAfterTools ? '{"end_turn":true}' : '{}';
      outputOrder.add(relayIndex);
      yield { type: 'block-start', index: relayIndex, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: relayIndex, id, name: continuationToolName, argumentsDelta: argumentsText };
      yield { type: 'block-end', index: relayIndex, block: { type: 'tool-call', id, name: continuationToolName, arguments: argumentsText } };
    }
    if (!ownIndices.size) {
      yield chunk;
      return;
    }
    const nextReason =
      relayNeeded || (successful && continueWorking && !endTurn && realToolCallCount > 0)
        ? { kind: 'tool-calls' }
        : chunk.reason?.kind === 'tool-calls' && realToolCallCount === 0
          ? { kind: 'stop' }
          : chunk.reason;
    let nextReplay = chunk.replayState;
    const input = [...inputOrder];
    if (
      !nextReplay ||
      typeof nextReplay !== 'object' ||
      Array.isArray(nextReplay) ||
      !Array.isArray(nextReplay.blocks) ||
      nextReplay.blocks.length !== input.length ||
      !input.every((index, position) => inputTypes.has(index) && nextReplay.blocks[position]?.type === inputTypes.get(index))
    ) {
      nextReplay = undefined;
    } else {
      const byIndex = new Map(input.map((index, position) => [index, nextReplay.blocks[position]]));
      const blocks = [...outputOrder].map(index => {
        if (index === relayIndex) return { type: 'tool-call' };
        return ownIndices.has(index) ? { type: 'text' } : byIndex.get(index);
      });
      const response =
        nextReplay.response &&
        typeof nextReplay.response === 'object' &&
        ['toolUse', 'stop'].includes(nextReplay.response.stopReason) &&
        successful
          ? { ...nextReplay.response, stopReason: nextReason?.kind === 'tool-calls' ? 'toolUse' : 'stop' }
          : nextReplay.response;
      nextReplay = { ...nextReplay, ...(response !== undefined ? { response } : {}), blocks };
    }
    const { replayState: _previousReplay, ...rest } = chunk;
    yield { ...rest, reason: nextReason, ...(nextReplay !== undefined ? { replayState: nextReplay } : {}) };
  }

  for await (const chunk of upstream) {
    signal?.throwIfAborted();
    if (!chunk || typeof chunk !== 'object') {
      yield chunk;
      continue;
    }
    if (Number.isSafeInteger(chunk.index)) {
      inputOrder.add(chunk.index);
      maxIndex = Math.max(maxIndex, chunk.index);
    }
    switch (chunk.type) {
      case 'block-start':
        inputTypes.set(chunk.index, chunk.blockType);
        if (chunk.blockType === 'tool-call') slots.set(chunk.index, createSlot(chunk, onArchivedNote, opts));
        else {
          outputOrder.add(chunk.index);
          yield chunk;
        }
        break;
      case 'tool-call-delta': {
        if (!inputTypes.has(chunk.index)) inputTypes.set(chunk.index, 'tool-call');
        let slot = slots.get(chunk.index);
        if (!slot) {
          slot = createSlot(undefined, onArchivedNote, opts);
          slots.set(chunk.index, slot);
        }
        slot.argumentsText += chunk.argumentsDelta ?? '';
        if (chunk.name) yield* identify(slot, chunk.index, chunk.name);
        if (slot.status === 'real') yield chunk;
        else if (slot.status === 'own' || slot.status === 'quick') yield* decode(slot, chunk.index, slot.decoder.feed(chunk.argumentsDelta));
        else slot.buffered.push(chunk);
        break;
      }
      case 'block-end': {
        if (!inputTypes.has(chunk.index)) inputTypes.set(chunk.index, chunk.block?.type);
        if (chunk.block?.type !== 'tool-call') {
          outputOrder.add(chunk.index);
          yield chunk;
          break;
        }
        const slot = slots.get(chunk.index) ?? createSlot(undefined, onArchivedNote, opts);
        yield* identify(slot, chunk.index, chunk.block.name);
        if (slot.status === 'own' || slot.status === 'quick') {
          const args = completeArguments(chunk.block.arguments, slot.argumentsText);
          let reply;
          if (slot.status === 'quick') {
            reply = parseQuickReply(args, opts.quickReplyToolName);
            if (slot.decoder.state === 'error' || !reply.message.startsWith(slot.decoder.content)) {
              throw new Error('QUICK_REPLY_ARGUMENTS_CONFLICT: completed arguments disagree with the streamed message.');
            }
          }
          if (slot.status === 'own' && args?.continue_working !== undefined && typeof args.continue_working !== 'boolean') {
            throw new TypeError('continue_working must be boolean.');
          }
          if (slot.status === 'own') continueWorking ||= args?.continue_working === true;
          const tail = slot.decoder.finish(args ?? chunk.block.arguments);
          if (reply && slot.emittedText + tail !== reply.message) {
            throw new Error('QUICK_REPLY_TEXT_MISMATCH: decoded assistant text does not match the completed message.');
          }
          yield* decode(slot, chunk.index, tail);
          if (reply) {
            endTurn ||= reply.endTurn;
            continueWorking ||= !reply.endTurn;
            quickReplies.push(reply);
          }
          yield {
            ...chunk,
            block: { type: 'text', text: slot.emittedText },
          };
        } else {
          if (typeof chunk.block?.arguments === 'string' && chunk.block.arguments.includes('"_placeholder"')) {
            const cleanedArgs = completeArguments(chunk.block.arguments);
            if (cleanedArgs && Object.prototype.hasOwnProperty.call(cleanedArgs, '_placeholder')) {
              const { _placeholder: _ignored, ...restArgs } = cleanedArgs;
              yield {
                ...chunk,
                block: { ...chunk.block, arguments: JSON.stringify(restArgs) },
              };
              slots.delete(chunk.index);
              break;
            }
          }
          yield chunk;
        }
        slots.delete(chunk.index);
        break;
      }
      case 'finish':
        if (!finished) {
          finished = true;
          yield* finish(chunk);
        }
        break;
      default:
        if (Number.isSafeInteger(chunk.index)) outputOrder.add(chunk.index);
        yield chunk;
    }
  }
  if (!finished && (continueWorking || endTurn || quickIndices.size || slots.size)) {
    yield* finish({ type: 'finish', reason: { kind: 'stop' } });
  }
  if (successfulCompletion) {
    signal?.throwIfAborted();
    for (const reply of quickReplies) if (reply.speakAloud) speakNotify(reply.message);
  }
}
