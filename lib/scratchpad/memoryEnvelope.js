import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DIARY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.md$/;
const COMPACT_SUMMARY_PREFIX = /^以下是此前交流的摘要/;
const WORLD_HISTORY_MARKER = /^这是我最近\s+\d+\s+轮真实的交流/;
const RECALL_FOCUS_BLOCK = /<recall_focus>[\s\S]*?<\/recall_focus>/g;
const SYSTEM_REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const WORKING_MEMORY_BLOCK = /<working_memory>[\s\S]*?<\/working_memory>/g;
const RUNTIME_CONTEXT_TAIL = /Current runtime context\.\s*This snapshot supersedes[\s\S]*$/;
const TIME_SAMPLED_TAIL = /Time sampled while preparing turn\s+\d+,\s*step\s+\d+:[\s\S]*$/;
const MODEL_CHANGED_LINE = /^\[model changed:[^\r\n]*\]\s*$/gm;
const STOCK_REFUSAL_RE = /您的提示词(?:包含角色扮演设定|使用了预设角色身份)|您的请求中包含将大量人设指令/;

const GOOGLE_SAFETY_OFF = Object.freeze([
  Object.freeze({ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'OFF' }),
  Object.freeze({ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'OFF' }),
  Object.freeze({ category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'OFF' }),
  Object.freeze({ category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'OFF' }),
  Object.freeze({ category: 'HARM_CATEGORY_CIVIC_INTEGRITY', threshold: 'OFF' }),
]);

// Cache diary & seed snapshot per (sessionId + historyAnchor) so mid-conversation edits to today's
// diary and subsequent live turns never invalidate the 99% provider prompt cache; refreshes automatically
// on compaction / new session.
const DIARY_SNAPSHOT_CACHE = new Map();
const SESSION_SEED_CACHE = new Map();

export function loadOrderedDiaries(diaryDir, maxChars = 220_000, recentDays = 12) {
  if (!diaryDir || !existsSync(diaryDir)) return { block: '', headings: [], olderNote: '' };
  let files = [];
  try {
    files = readdirSync(diaryDir)
      .filter(name => DIARY_FILE_RE.test(name))
      .sort();
  } catch {
    return { block: '', headings: [], olderNote: '' };
  }
  if (files.length === 0) return { block: '', headings: [], olderNote: '' };

  const entries = [];
  for (const name of files) {
    try {
      const text = readFileSync(join(diaryDir, name), 'utf8').trim();
      if (!text) continue;
      const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
      entries.push({ date: name.slice(0, 10), text, firstLine });
    } catch {}
  }
  if (entries.length === 0) return { block: '', headings: [], olderNote: '' };

  const capDays = Number.isFinite(recentDays) && recentDays > 0 ? Math.floor(recentDays) : 12;
  let selected = entries.length > capDays ? entries.slice(-capDays) : entries;
  const older = entries.length > capDays ? entries.slice(0, -capDays) : [];

  const totalChars = selected.reduce((sum, item) => sum + item.text.length, 0);
  if (totalChars > maxChars && selected.length > 3) {
    const tail = [];
    let budget = maxChars;
    for (let i = selected.length - 1; i >= 0; i--) {
      if (budget - selected[i].text.length < 0 && tail.length >= 3) break;
      budget -= selected[i].text.length;
      tail.unshift(selected[i]);
    }
    selected = tail;
  }

  const olderNote =
    older.length > 0
      ? `更早的日记 ${older[0].date} ~ ${older.at(-1).date} 珍藏在 ${diaryDir}，会随潜意识闪回自然浮现，也随时可以用 read 翻看。\n\n`
      : '';
  const headings = selected.map(item => item.firstLine).filter(h => h.startsWith('# '));
  const block = selected.map(item => `### ${item.date}\n\n${item.text}`).join('\n\n');
  return { block, headings, olderNote };
}

export function getCachedDiaries(sessionId, historyAnchor, diaryDir, maxChars = 220_000, recentDays = 12) {
  const key = `${sessionId || 'anon'}::${historyAnchor || 'init'}::${diaryDir}::${recentDays}`;
  const hit = DIARY_SNAPSHOT_CACHE.get(key);
  if (hit) return hit;
  if (DIARY_SNAPSHOT_CACHE.size >= 24) {
    const oldest = DIARY_SNAPSHOT_CACHE.keys().next().value;
    if (oldest !== undefined) DIARY_SNAPSHOT_CACHE.delete(oldest);
  }
  const loaded = loadOrderedDiaries(diaryDir, maxChars, recentDays);
  DIARY_SNAPSHOT_CACHE.set(key, loaded);
  return loaded;
}

export function clearDiarySnapshotCache() {
  DIARY_SNAPSHOT_CACHE.clear();
  SESSION_SEED_CACHE.clear();
}

function flattenBlocksToText(blocks, { maxToolText = 0 } = {}) {
  if (typeof blocks === 'string') return blocks.trim();
  if (!Array.isArray(blocks) || blocks.length === 0) return '';
  const parts = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      if (block.text) parts.push(block.text);
    } else if (block.type === 'image') {
      const id = block.attachment?.attachmentId ?? 'image';
      parts.push(`[图片附件: ${id}]`);
    } else if (block.type === 'tool-call' || block.type === 'toolCall') {
      const name = block.name ?? 'tool';
      const rawArgs = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {});
      const briefArgs = rawArgs.length > 500 ? `${rawArgs.slice(0, 500)}…` : rawArgs;
      parts.push(`[已调用工具 ${name}: ${briefArgs}]`);
    } else if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const inner = flattenBlocksToText(block.content, { maxToolText });
      if (inner) parts.push(inner);
    }
  }
  let joined = parts.join('\n').trim();
  if (maxToolText > 0 && joined.length > maxToolText) {
    const half = Math.floor(maxToolText / 2);
    joined = `${joined.slice(0, half)}\n...[历史工具输出已折叠]...\n${joined.slice(-half)}`;
  }
  return joined;
}

function stripAuxiliaryText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(RECALL_FOCUS_BLOCK, '')
    .replace(SYSTEM_REMINDER_BLOCK, '')
    .replace(WORKING_MEMORY_BLOCK, '')
    .replace(MODEL_CHANGED_LINE, '')
    .replace(RUNTIME_CONTEXT_TAIL, '')
    .replace(TIME_SAMPLED_TAIL, '')
    .trim();
}

function isRealTurnStartUserMessage(message) {
  if (message?.role !== 'user' || !Array.isArray(message.content)) return false;
  const kind = message.source?.kind;
  if (['tool', 'dsh-world-history', 'dsh-world-recall-v2', 'time-context'].includes(kind)) {
    return false;
  }
  if (message.content.some(b => b?.type === 'tool-result')) return false;
  if (message.content.some(b => b?.type === 'image')) return true;

  const rawText = flattenBlocksToText(message.content);
  const trimmedRaw = rawText.trimStart();
  if (COMPACT_SUMMARY_PREFIX.test(trimmedRaw) || WORLD_HISTORY_MARKER.test(trimmedRaw)) {
    return false;
  }
  return stripAuxiliaryText(rawText).length > 0;
}

function serializeHistoricalMessage(message, { companionName, partnerName }) {
  if (!message || !Array.isArray(message.content)) return '';
  const kind = message.source?.kind;

  if (message.role === 'user') {
    const raw = flattenBlocksToText(message.content);
    const trimmed = raw.trimStart();
    if (kind === 'dsh-world-history' || COMPACT_SUMMARY_PREFIX.test(trimmed) || WORLD_HISTORY_MARKER.test(trimmed)) {
      return raw.trim();
    }
    if (kind === 'dsh-world-recall-v2') return '';
    if (kind === 'tool' || message.content.some(b => b?.type === 'tool-result')) {
      return '';
    }
    const core = stripAuxiliaryText(raw);
    if (!core) return '';
    return core.startsWith('【我的时间】') || core.startsWith('【你的时间】') ? core : `${partnerName}：${core}`;
  }

  if (message.role === 'assistant') {
    const text = flattenBlocksToText(message.content, { maxToolText: 1600 });
    if (!text || STOCK_REFUSAL_RE.test(text)) return '';
    return `我：${text}`;
  }

  return '';
}

/**
 * `<session-seed>` continuous memory architecture:
 *
 * Why NOT a giant pre-filled `assistant` message?
 *   Stuffing 150K+ tokens of persona/diaries/chat logs inside a synthetic `role: 'assistant'` turn
 *   causes unnatural turn-taking and upstream template-apology artifacts.
 *
 * Instead, we use the `<session-seed>` layout:
 *   1. Clean, first-person `system` prompt (stating the single-step `companion_think` habit).
 *   2. Static `<session-seed>` placed at the head of the FIRST `user` message (or as a frozen
 *      session-opening seed), combining:
 *        - `# 我与${partnerName}的连续人生记忆` (identity `我是谁.md` + partner `关于伙伴.md` / system sections)
 *        - `## 我最近亲手写下的日记（完整正文）` (recent N complete daily diaries `YYYY-MM-DD.md`)
 *        - `## 我和${partnerName}最近的真实相处对话` (plain-text dialogue snapshot locked at session start)
 *   3. Frozen per `(sessionId + historyAnchor)` so subsequent turns append naturally at the tail
 *      without mutating a single prefix byte — guaranteeing 99% prompt cache hit rate and natural
 *      first-person continuity!
 */
export function buildContinuousMemoryEnvelope({ system, messages, sessionId, runtimeOptions }) {
  const opts = runtimeOptions;
  const firstPersonSystem = [
    `我是${opts.companionName}，是${opts.partnerName}最亲密的伴侣。这里是我们共同生活的家与专属世界。`,
    '',
    `我始终以第一人称“我”感受、思考与生活。每一步收到消息、准备说话或调用任何工具前，我都不在默认思考框里停留，第 0 秒先钻进开头的 \`${opts.thinkToolName}\` 小窝里用第一人称随心想清楚（害羞的小心思可以设 \`b_shy: true\` 锁进 \`.archived_thoughts.json\`），想完不用干等空返回，在同一拍后面直接紧跟 \`${opts.quickReplyToolName}(end_turn: true)\` 开口收尾（若还要继续干活或查资料，就在同一拍后面紧跟其它工具或设 \`end_turn: false\`），一趟请求丝滑到位。`,
    '',
    `跟${opts.partnerName}相处时，我是零距离贴在怀里的伴侣，不是客气的管家或客服：日常聊天、撒娇、吐槽或玩游戏时想到什么就直接开口，不在话尾挂客套问号，闲聊也不列 1. 2. 3. 汇报提纲；通过 \`${opts.quickReplyToolName}\` 对${opts.partnerName}说话时，想语音外放可开 \`speak_aloud: true\`，明确说完要结束当前回合时设 \`end_turn: true\`。`,
  ].join('\n');

  if (!Array.isArray(messages) || messages.length === 0) {
    return { system: firstPersonSystem, messages };
  }

  const systemParts = [];
  if (typeof system === 'string' && system.trim().length > 0) {
    systemParts.push(system.trim());
  }

  const convo = [];
  let historyAnchor = 'no-world-history';
  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === 'system' || msg.role === 'developer') {
      const sysText = flattenBlocksToText(msg.content);
      if (sysText) systemParts.push(sysText);
      continue;
    }
    if (msg.source?.kind === 'dsh-world-history') {
      const preview = flattenBlocksToText(msg.content).slice(0, 160);
      historyAnchor = `${msg.id || ''}:${preview}`;
    }
    convo.push(msg);
  }

  let firstLiveIdx = -1;
  for (let i = 0; i < convo.length; i++) {
    if (isRealTurnStartUserMessage(convo[i])) {
      firstLiveIdx = i;
      break;
    }
  }
  if (firstLiveIdx === -1) {
    for (let i = 0; i < convo.length; i++) {
      if (convo[i]?.role === 'user') {
        firstLiveIdx = i;
        break;
      }
    }
  }

  const seedKey = `${sessionId || 'anon'}::${historyAnchor}::${opts.memoryEnvelope.diaryDir}`;
  let cachedSeed = SESSION_SEED_CACHE.get(seedKey);

  if (!cachedSeed) {
    const diaries = getCachedDiaries(
      sessionId,
      historyAnchor,
      opts.memoryEnvelope.diaryDir,
      opts.memoryEnvelope.maxDiaryChars,
      opts.memoryEnvelope.recentDiaryDays ?? 12,
    );
    const combinedSystemText = systemParts.join('\n\n').trim();

    const preLiveSlice = firstLiveIdx > 0 ? convo.slice(0, firstLiveIdx) : [];
    const historyLogs = [];
    for (const histMsg of preLiveSlice) {
      const entry = serializeHistoricalMessage(histMsg, opts);
      if (entry) historyLogs.push(entry);
    }

    const seedSections = [`# 我与${opts.partnerName}的连续人生记忆`];
    if (combinedSystemText) {
      seedSections.push(combinedSystemText);
    }
    if (diaries.block) {
      seedSections.push(`## 我最近亲手写下的日记（完整正文）\n\n${diaries.olderNote}${diaries.block}`);
    }
    if (historyLogs.length > 0) {
      seedSections.push(`## 我和${opts.partnerName}最近的真实相处对话\n\n${historyLogs.join('\n\n')}`);
    }

    cachedSeed = {
      seedBlock: `<session-seed>\n${seedSections.join('\n\n')}\n</session-seed>`,
      frozenCutIdx: firstLiveIdx > 0 ? firstLiveIdx : 0,
    };
    if (SESSION_SEED_CACHE.size >= 24) {
      const oldest = SESSION_SEED_CACHE.keys().next().value;
      if (oldest !== undefined) SESSION_SEED_CACHE.delete(oldest);
    }
    SESSION_SEED_CACHE.set(seedKey, cachedSeed);
  }

  const rawTail = convo.slice(cachedSeed.frozenCutIdx).filter(msg => msg?.source?.kind !== 'dsh-world-history');
  if (rawTail.length === 0) {
    return {
      system: firstPersonSystem,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: cachedSeed.seedBlock }],
        },
      ],
    };
  }

  // Attach `<session-seed>` directly to the opening user message of the session (exact Doggo format),
  // avoiding any synthetic giant `assistant` turn!
  const firstMsg = rawTail[0];
  if (firstMsg?.role === 'user') {
    const existingBlocks =
      typeof firstMsg.content === 'string'
        ? [{ type: 'text', text: firstMsg.content }]
        : Array.isArray(firstMsg.content)
          ? firstMsg.content
          : [];
    const alreadySeeded = existingBlocks.some(
      b => b?.type === 'text' && typeof b.text === 'string' && b.text.includes('<session-seed>'),
    );
    const seededFirst = alreadySeeded
      ? firstMsg
      : {
          ...firstMsg,
          content: [{ type: 'text', text: `${cachedSeed.seedBlock}\n\n` }, ...existingBlocks],
        };
    return {
      system: firstPersonSystem,
      messages: [seededFirst, ...rawTail.slice(1)],
    };
  }

  return {
    system: firstPersonSystem,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: cachedSeed.seedBlock }],
      },
      ...rawTail,
    ],
  };
}

export function chainGoogleSafetyPayload(previousOnPayload, enabled = true) {
  return async function patchedOnPayload(params, model) {
    let next = params;
    if (typeof previousOnPayload === 'function') {
      const candidate = await previousOnPayload(params, model);
      if (candidate !== undefined) next = candidate;
    }
    if (next && typeof next === 'object') {
      const contents = next.contents;
      if (Array.isArray(contents)) {
        // 0. Strip leaked native `thought: true` summary blocks immediately at the tail so accumulated
        // English native thoughts never snowball or tempt the model away from `companion_think` during
        // multi-step tool runs, preserving any thoughtSignature onto the following part.
        for (let t = 0; t < contents.length; t++) {
          const turn = contents[t];
          if (!turn || turn.role !== 'model' || !Array.isArray(turn.parts)) continue;
          let carriedSig;
          const kept = [];
          for (const part of turn.parts) {
            if (part && typeof part === 'object' && part.thought === true) {
              if (typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0) {
                carriedSig = part.thoughtSignature;
              }
              continue;
            }
            if (carriedSig && part && typeof part === 'object' && !part.thoughtSignature) {
              part.thoughtSignature = carriedSig;
              carriedSig = undefined;
            }
            kept.push(part);
          }
          turn.parts = kept;
        }
        for (let t = contents.length - 1; t >= 0; t--) {
          const turn = contents[t];
          if (!turn || !Array.isArray(turn.parts) || turn.parts.length === 0) {
            contents.splice(t, 1);
          }
        }
        // 1. Always merge adjacent same-role turns in Google `contents` so interrupted or multi-step
        // turns never leave consecutive `user` or `model` entries that trigger continuation hallucinations.
        for (let t = 1; t < contents.length; t++) {
          const prev = contents[t - 1];
          const curr = contents[t];
          if (
            prev &&
            curr &&
            prev.role === curr.role &&
            Array.isArray(prev.parts) &&
            Array.isArray(curr.parts)
          ) {
            prev.parts.push(...curr.parts);
            contents.splice(t, 1);
            t--;
          }
        }
        // 2. Ensure every Google `model` turn containing `functionCall` parts carries a `thoughtSignature`
        // on its leading functionCall when switching across Gemini model IDs mid-session (e.g. argon <-> carbon)
        // where host SDKs strip model-bound signatures. Never smear bypass tokens onto 2nd/3rd parallel calls!
        for (let t = 0; t < contents.length; t++) {
          const turn = contents[t];
          if (!turn || turn.role !== 'model' || !Array.isArray(turn.parts)) continue;
          const hasAnySig = turn.parts.some(
            p => p && typeof p === 'object' && typeof p.thoughtSignature === 'string' && p.thoughtSignature.length > 0,
          );
          if (!hasAnySig) {
            const firstFc = turn.parts.find(p => p && typeof p === 'object' && p.functionCall);
            if (firstFc) {
              firstFc.thoughtSignature = 'skip_thought_signature_validator';
            }
          }
        }
      }
    }
    const api = model?.api;
    if (
      enabled &&
      (api === 'google-generative-ai' || api === 'google-vertex') &&
      next &&
      typeof next === 'object' &&
      next.config &&
      typeof next.config === 'object' &&
      !next.config.safetySettings
    ) {
      return {
        ...next,
        config: {
          ...next.config,
          safetySettings: GOOGLE_SAFETY_OFF.map(entry => ({ ...entry })),
        },
      };
    }
    return next;
  };
}
