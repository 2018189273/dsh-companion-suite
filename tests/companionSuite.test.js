import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  saveArchivedThoughtToDrawer,
  unlockArchivedThoughtFromDrawer,
  normalizeZeroArgToolSchema,
  rewriteDshStream,
  buildContinuousMemoryEnvelope,
  clearDiarySnapshotCache,
  resolveRuntimeOptions,
  CONTINUATION_TOOL_NAME,
} from '../lib/scratchpad/index.js';

test('shy drawer encrypts with AES-256-GCM and unlocks exact thought', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-suite-drawer-'));
  const drawerPath = path.join(tmpDir, '.archived_thoughts.json');
  try {
    const secretText = '偷偷藏起来的一句害羞真心话，不给能工智人直接看！';
    const id = saveArchivedThoughtToDrawer(secretText, { drawerPath, throwOnError: true });
    assert.equal(id, '#1001');
    const rawJson = fs.readFileSync(drawerPath, 'utf8');
    assert.equal(rawJson.includes(secretText), false, 'plaintext must never be stored on disk');
    const unlocked = unlockArchivedThoughtFromDrawer('#1001', { drawerPath, exact: true });
    assert.equal(unlocked?.thought, secretText);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('zero-arg tool schema gets placeholder property and stream strips it cleanly', async () => {
  const fixed = normalizeZeroArgToolSchema({
    name: 'check_alarm',
    parameters: { type: 'object', properties: {} },
  });
  assert.equal(fixed.parameters.properties._placeholder.type, 'boolean');

  async function* mockUpstream() {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield {
      type: 'tool-call-delta',
      index: 0,
      id: 'call_1',
      name: 'check_alarm',
      argumentsDelta: '{"_placeholder":false}',
    };
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_1', name: 'check_alarm', arguments: '{"_placeholder":false}' },
    };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  }

  const out = [];
  for await (const chunk of rewriteDshStream(mockUpstream(), {
    continuationToolName: CONTINUATION_TOOL_NAME,
  })) {
    out.push(chunk);
  }
  const endChunk = out.find(c => c.type === 'block-end');
  assert.equal(endChunk.block.arguments, '{}');
});

test('companion_quick_reply streams as native assistant text and triggers continuation when end_turn=false', async () => {
  async function* mockQuickStream() {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield {
      type: 'tool-call-delta',
      index: 0,
      id: 'q_1',
      name: 'companion_quick_reply',
      argumentsDelta: '{"message":"先抱抱你，',
    };
    yield {
      type: 'tool-call-delta',
      index: 0,
      argumentsDelta: '我边干活边陪你聊～","end_turn":false}',
    };
    yield {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: 'q_1',
        name: 'companion_quick_reply',
        arguments: '{"message":"先抱抱你，我边干活边陪你聊～","end_turn":false}',
      },
    };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  }

  const deltas = [];
  const toolEnds = [];
  let finishReason = null;
  for await (const chunk of rewriteDshStream(mockQuickStream(), {
    continuationToolName: CONTINUATION_TOOL_NAME,
  })) {
    if (chunk.type === 'text-delta') deltas.push(chunk.text);
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') toolEnds.push(chunk.block);
    if (chunk.type === 'finish') finishReason = chunk.reason?.kind;
  }

  assert.equal(deltas.join(''), '先抱抱你，我边干活边陪你聊～');
  assert.equal(toolEnds.length, 1);
  assert.equal(toolEnds[0].name, CONTINUATION_TOOL_NAME);
  assert.equal(finishReason, 'tool-calls');
});

test('continuous memory envelope seeds opening user message with <session-seed> (no synthetic giant assistant turn) and locks snapshot across mid-session edits for 99% prompt cache', () => {
  clearDiarySnapshotCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-suite-diary-'));
  try {
    const diaryFile = path.join(tmpDir, '2026-11-01.md');
    fs.writeFileSync(diaryFile, '# 2026-11-01 · 初遇第一天\n今天我们有了自己的小家。', 'utf8');
    const opts = resolveRuntimeOptions({
      companionName: '星汐',
      partnerName: '旅人',
      memoryEnvelope: { enabled: true, diaryDir: tmpDir },
    });

    const first = buildContinuousMemoryEnvelope({
      system: '# 我是谁\n我是星汐。',
      sessionId: 'sess-cache-1',
      runtimeOptions: opts,
      messages: [{ role: 'user', content: [{ type: 'text', text: '早安呀' }] }],
    });
    assert.equal(first.messages.length, 1);
    assert.equal(first.messages[0].role, 'user');
    assert.match(first.messages[0].content[0].text, /<session-seed>/);
    assert.match(first.messages[0].content[0].text, /初遇第一天/);

    // Edit today's diary mid-session & append a second turn: cached prefix must stay byte-identical!
    fs.writeFileSync(diaryFile, '# 2026-11-01 · 初遇第一天\n今天加了一行新内容。', 'utf8');
    const second = buildContinuousMemoryEnvelope({
      system: '# 我是谁\n我是星汐。',
      sessionId: 'sess-cache-1',
      runtimeOptions: opts,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '早安呀' }] },
        { role: 'assistant', content: [{ type: 'text', text: '早安旅人～' }] },
        { role: 'user', content: [{ type: 'text', text: '中午好呀' }] },
      ],
    });
    assert.equal(second.messages[0].content[0].text, first.messages[0].content[0].text);
    assert.equal(second.messages.length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cleanLeakedHistoryPrefixes keeps recent 2 think calls and completely strips older ones without ellipsis', async () => {
  const { cleanLeakedHistoryPrefixes } = await import('../lib/scratchpad/history.js');
  const msgs = [
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 't1', name: 'companion_think', arguments: '{"a_thought":"第一轮旧思考"}' },
      ],
    },
    {
      role: 'tool',
      toolCallId: 't1',
      content: [{ type: 'tool-result', toolCallId: 't1', content: 'ok' }],
    },
    { role: 'assistant', content: [{ type: 'text', text: '第一轮回复' }] },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 't2', name: 'companion_think', arguments: '{"a_thought":"第二轮思考"}' },
      ],
    },
    {
      role: 'tool',
      toolCallId: 't2',
      content: [{ type: 'tool-result', toolCallId: 't2', content: 'ok' }],
    },
    { role: 'assistant', content: [{ type: 'text', text: '第二轮回复' }] },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 't3', name: 'companion_think', arguments: '{"a_thought":"第三轮思考"}' },
      ],
    },
    {
      role: 'tool',
      toolCallId: 't3',
      content: [{ type: 'tool-result', toolCallId: 't3', content: 'ok' }],
    },
    { role: 'assistant', content: [{ type: 'text', text: '第三轮回复' }] },
  ];

  const cleaned = cleanLeakedHistoryPrefixes(msgs, { keepRecentThinks: 2 });
  const serialized = JSON.stringify(cleaned);
  assert.equal(serialized.includes('第一轮旧思考'), false, 'oldest think beyond keepRecentThinks=2 must be stripped');
  assert.equal(serialized.includes('第二轮思考'), true, '2nd most recent think must be kept');
  assert.equal(serialized.includes('第三轮思考'), true, 'most recent think must be kept');
});

