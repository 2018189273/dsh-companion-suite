import { unlockArchivedThoughtFromDrawer } from './archive.js';
import { DEFAULT_THINK_TOOL_NAME, CONTINUATION_TOOL_NAME } from './protocol.js';

const ARCHIVE_PREFIX = /^> 🙈 \*\*【Encrypted Note Archive (#[0-9]+)】\*\*[^\r\n]*(?:\r?\n){2}/;
const NOTE_PREFIX = /^> 💭 \*\*【[^】]*?(?:Note|脑内小剧场)】\*\*(?:\r?\n>[^\r\n]*)*(?:\r?\n){2}/;
const REFUSAL_TEXT = /The prompt could not be submitted|violate Google's \[Generative AI Prohibited Use policy\]|您的输入包含一段长篇的角色扮演历史记录|触发了 Google Gemini 内容安全审查策略/i;
const CALL_PREFIX = /^\[::call:[^\]]*\]\s*/;
const archivePrefix = text => ARCHIVE_PREFIX.exec(text.replace(CALL_PREFIX, ''));

function defaultReadArchivedNote(id, drawerPath) {
  const entry = unlockArchivedThoughtFromDrawer(id, { drawerPath, exact: true });
  if (!entry) throw new Error(`ARCHIVED_NOTE_UNAVAILABLE: ${id} is missing or cannot be decrypted.`);
  return entry.thought;
}

export function createNoteMemory(drawerPath) {
  const sessions = new Map();
  return {
    observe(session, event) {
      if (!session?.id || !['turn/start', 'step/start', 'assistant/message', 'turn/end'].includes(event?.type)) return;
      let state = sessions.get(session.id);
      if (state?.session !== session) state = undefined;
      if (state && Number.isSafeInteger(event.seq) && event.seq <= state.seq) return;
      const turn = event.data?.turn;
      if (event.type === 'turn/start' || event.type === 'step/start') {
        if (!state || state.turn !== turn) {
          state = { session, turn, open: true, ids: new Set(), notes: new Map(), seq: -1 };
          sessions.set(session.id, state);
        }
      }
      if (!state) return;
      if (Number.isSafeInteger(event.seq)) state.seq = event.seq;
      if (event.type === 'assistant/message' && state.open && state.turn === turn) {
        if (event.data.message?.id) state.ids.add(event.data.message.id);
      }
      if (event.type === 'turn/end' && state.turn === turn) {
        state.open = false;
        state.ids.clear();
        state.notes.clear();
      }
    },
    scope(sessionId) {
      const state = sessions.get(sessionId);
      return state?.open ? state : undefined;
    },
    remember(sessionId, { archiveId, thought }, scope = this.scope(sessionId)) {
      if (scope && scope === this.scope(sessionId)) scope.notes.set(archiveId, thought);
    },
    reader(sessionId, messages, scope = this.scope(sessionId)) {
      const referenced = new Set();
      for (const message of Array.isArray(messages) ? messages : []) {
        if (!scope?.ids.has(message?.id) || message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block?.type !== 'text' || typeof block.text !== 'string') continue;
          const match = archivePrefix(block.text);
          if (match) referenced.add(match[1]);
        }
      }
      if (scope) for (const id of scope.notes.keys()) if (!referenced.has(id)) scope.notes.delete(id);
      return id => {
        if (!scope || scope !== this.scope(sessionId)) throw new Error('NOTE_TURN_ENDED: the note does not belong to an active turn.');
        const cached = scope.notes.get(id);
        if (cached !== undefined) return cached;
        const thought = defaultReadArchivedNote(id, drawerPath);
        scope.notes.set(id, thought);
        return thought;
      };
    },
    clear(sessionId) {
      if (sessionId !== undefined) {
        const state = sessions.get(sessionId);
        if (state) {
          state.open = false;
          state.ids.clear();
          state.notes.clear();
        }
        sessions.delete(sessionId);
      } else {
        for (const id of sessions.keys()) this.clear(id);
      }
    },
  };
}

export function cleanLeakedHistoryPrefixes(
  messages,
  {
    thinkToolName = DEFAULT_THINK_TOOL_NAME,
    drawerPath,
    readNote = id => defaultReadArchivedNote(id, drawerPath),
    isCurrentMessage = () => false,
    keepRecentThinks = 0,
    preserveMidTurnThinks = false,
  } = {},
) {
  if (!Array.isArray(messages)) return messages;
  const noteToolNames = new Set([thinkToolName, DEFAULT_THINK_TOOL_NAME, 'agent_think']);
  const currentMessages = new Set();
  const removedCalls = new Set();
  const removedIds = new Set();

  let lastCompletedReplyIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const hasNonThinkToolCall = m.content.some(b => {
      if (b?.type !== 'tool-call') return false;
      const bare = typeof b.name === 'string' ? b.name.split(':').at(-1) : '';
      return !noteToolNames.has(bare);
    });
    const hasVisibleText = m.content.some(
      b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0 && !REFUSAL_TEXT.test(b.text),
    );
    const hasSettledConcludeCall =
      i < messages.length - 1 &&
      m.content.some(
        b =>
          b?.type === 'tool-call' &&
          typeof b.name === 'string' &&
          b.name.split(':').at(-1) === CONTINUATION_TOOL_NAME &&
          /"end_turn"\s*:\s*true/.test(String(b.arguments ?? '')),
      );
    if ((!hasNonThinkToolCall || hasSettledConcludeCall) && hasVisibleText) {
      lastCompletedReplyIdx = i;
      break;
    }
  }

  // Locate all completed non-shy think tool calls so we can keep the most recent `keepRecentThinks`
  // (default 2) while completely stripping older ones (never replacing with `"..."` which tempts
  // the model to mimic `"..."`!).
  const historicalThinkBlocks = [];
  for (let idx = 0; idx <= lastCompletedReplyIdx; idx++) {
    const message = messages[idx];
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    if (isCurrentMessage(message)) continue;
    for (const block of message.content) {
      const bareName = block?.type === 'tool-call' && typeof block.name === 'string' ? block.name.split(':').at(-1) : '';
      const hasShyFlag = Boolean(block?.arguments && /"(?:b_shy|b_archive)"\s*:\s*true/.test(String(block.arguments)));
      if (noteToolNames.has(bareName) && !hasShyFlag) {
        historicalThinkBlocks.push(block);
      }
    }
  }
  const keptHistoricalThinks = new Set(
    keepRecentThinks > 0 ? historicalThinkBlocks.slice(-keepRecentThinks) : [],
  );
  if (preserveMidTurnThinks) {
    for (let idx = 0; idx < lastCompletedReplyIdx; idx++) {
      const message = messages[idx];
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
      let nextIdx = idx + 1;
      while (
        nextIdx < messages.length &&
        (messages[nextIdx]?.role === 'tool' ||
          (messages[nextIdx]?.role === 'user' &&
            (messages[nextIdx].source?.kind === 'tool' ||
              (Array.isArray(messages[nextIdx].content) &&
                messages[nextIdx].content.some(b => b?.type === 'tool-result')))))
      ) {
        nextIdx++;
      }
      if (messages[nextIdx]?.role === 'assistant') {
        for (const block of message.content) {
          const bareName = block?.type === 'tool-call' && typeof block.name === 'string' ? block.name.split(':').at(-1) : '';
          const hasShyFlag = Boolean(block?.arguments && /"(?:b_shy|b_archive)"\s*:\s*true/.test(String(block.arguments)));
          if (noteToolNames.has(bareName) && !hasShyFlag) keptHistoricalThinks.add(block);
        }
      }
    }
  }

  for (let idx = 0; idx < messages.length; idx++) {
    const message = messages[idx];
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const current = isCurrentMessage(message);
    const unfinishedChain = idx > lastCompletedReplyIdx;
    if (current) currentMessages.add(message);
    for (const block of message.content) {
      const bareName = block?.type === 'tool-call' && typeof block.name === 'string' ? block.name.split(':').at(-1) : '';
      const hasShyFlag = Boolean(block?.arguments && /"(?:b_shy|b_archive)"\s*:\s*true/.test(String(block.arguments)));
      if (
        bareName !== CONTINUATION_TOOL_NAME &&
        (current || (unfinishedChain && !hasShyFlag) || keptHistoricalThinks.has(block) || !noteToolNames.has(bareName))
      ) {
        continue;
      }
      removedCalls.add(block);
      if (typeof block.id === 'string' && block.id.length) removedIds.add(block.id);
    }
  }

  const cleaned = messages.flatMap(message => {
    if (
      (message?.role === 'tool' || (message?.role === 'user' && message.source?.kind === 'tool')) &&
      removedIds.has(message.toolCallId ?? message.source?.callId) &&
      (!Array.isArray(message.content) || !message.content.some(block => block?.type === 'tool-result'))
    ) {
      return [];
    }
    if (!Array.isArray(message?.content)) return [message];
    const assistant = message.role === 'assistant';
    const resultMessage = message.role === 'user' || message.role === 'tool';
    if (!assistant && !resultMessage) return [message];
    const current = currentMessages.has(message);
    const replay = message.source?.replayState;
    const changedIndices = new Set();
    const keptIndices = [];
    const content = [];
    let carriedSig;
    let sigTransferredToFirst = false;
    message.content.forEach((block, index) => {
      const isRemovedAssistantCall = assistant && removedCalls.has(block);
      if (isRemovedAssistantCall) {
        const blockSig =
          (typeof block?.thoughtSignature === 'string' && block.thoughtSignature) ||
          (typeof replay?.blocks?.[index]?.thoughtSignature === 'string' && replay.blocks[index].thoughtSignature) ||
          undefined;
        if (blockSig) carriedSig = blockSig;
      }
      let next =
        isRemovedAssistantCall ||
        (resultMessage && block?.type === 'tool-result' && removedIds.has(block.toolCallId))
          ? null
          : block;
      if (assistant && block?.type === 'text' && typeof block.text === 'string') {
        if (REFUSAL_TEXT.test(block.text)) {
          next = null;
        } else {
          let text = block.text.replace(CALL_PREFIX, '');
          const match = ARCHIVE_PREFIX.exec(text);
          if (current && match) {
            const quoted = readNote(match[1])
              .split('\n')
              .map(line => '> ' + line)
              .join('\n');
            text = `> 💭 **【Assistant Work Note — hidden from user】**\n${quoted}\n\n${text.slice(match[0].length)}`;
          } else if (!current) {
            let prefix;
            while ((prefix = ARCHIVE_PREFIX.exec(text) ?? NOTE_PREFIX.exec(text))) text = text.slice(prefix[0].length);
          }
          if (text !== block.text) {
            const { textSignature: _signature, ...rest } = block;
            next = text ? { ...rest, text } : null;
          }
        }
      }
      if (assistant && next && carriedSig) {
        if (next.type === 'tool-call' && !next.thoughtSignature) {
          next = { ...next, thoughtSignature: carriedSig };
          sigTransferredToFirst = content.length === 0;
          carriedSig = undefined;
        } else if (next.type === 'text' && !next.textSignature) {
          next = { ...next, textSignature: carriedSig };
          sigTransferredToFirst = content.length === 0;
          carriedSig = undefined;
        }
      }
      if (next !== block) changedIndices.add(index);
      if (next) {
        content.push(next);
        keptIndices.push(index);
      }
    });
    if (!changedIndices.size) return [message];
    if (!content.length) return [];
    let source = message.source;
    if (replay !== undefined) {
      const { replayState: _oldReplay, ...rest } = source;
      if (
        Array.isArray(replay?.blocks) &&
        replay.blocks.length === message.content.length &&
        message.content.every((block, index) => replay.blocks[index]?.type === block?.type)
      ) {
        const blocks = keptIndices.map((index, position) => {
          const baseBlock = changedIndices.has(index)
            ? {
                type: content[position].type,
                ...(content[position].thoughtSignature ? { thoughtSignature: content[position].thoughtSignature } : {}),
                ...(content[position].textSignature ? { thoughtSignature: content[position].textSignature } : {}),
              }
            : replay.blocks[index];
          if (position === 0 && sigTransferredToFirst && !baseBlock?.thoughtSignature) {
            const inherited = content[0]?.thoughtSignature || content[0]?.textSignature;
            return inherited ? { ...baseBlock, thoughtSignature: inherited } : baseBlock;
          }
          return baseBlock;
        });
        const removedTool = message.content.some((block, index) => block?.type === 'tool-call' && changedIndices.has(index));
        const stopReason = content.some(block => block?.type === 'tool-call') ? 'toolUse' : 'stop';
        const response =
          assistant && removedTool && ['toolUse', 'stop'].includes(replay.response?.stopReason) && replay.response.stopReason !== stopReason
            ? { ...replay.response, stopReason }
            : replay.response;
        source = { ...rest, replayState: { ...replay, ...(response === undefined ? {} : { response }), blocks } };
      } else source = rest;
    }
    return [{ ...message, content, ...(source === undefined ? {} : { source }) }];
  });

  return cleaned.length === messages.length && cleaned.every((message, index) => message === messages[index]) ? messages : cleaned;
}
