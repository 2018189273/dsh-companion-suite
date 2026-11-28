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

test('1-request same-beat [companion_think, companion_quick_reply(end_turn:true)] concludes in one pass and strips cleanly on next turn for 99% cache', async () => {
  const { cleanLeakedHistoryPrefixes } = await import('../lib/scratchpad/history.js');

  async function* mockOnePassStream() {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield {
      type: 'tool-call-delta',
      index: 0,
      id: 'th_1',
      name: 'companion_think',
      argumentsDelta: '{"a_thought":"先在开头把心里话想得透透的，不用多跑第二趟请求！"}',
    };
    yield {
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: 'th_1',
        name: 'companion_think',
        arguments: '{"a_thought":"先在开头把心里话想得透透的，不用多跑第二趟请求！"}',
      },
    };
    yield { type: 'block-start', index: 1, blockType: 'tool-call' };
    yield {
      type: 'tool-call-delta',
      index: 1,
      id: 'qr_1',
      name: 'companion_quick_reply',
      argumentsDelta: '{"message":"一趟请求直接扑进怀里收工啦～","end_turn":true}',
    };
    yield {
      type: 'block-end',
      index: 1,
      block: {
        type: 'tool-call',
        id: 'qr_1',
        name: 'companion_quick_reply',
        arguments: '{"message":"一趟请求直接扑进怀里收工啦～","end_turn":true}',
      },
    };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  }

  const assistantContent = [];
  for await (const chunk of rewriteDshStream(mockOnePassStream(), {
    continuationToolName: CONTINUATION_TOOL_NAME,
  })) {
    if (chunk.type === 'block-end' && chunk.block) assistantContent.push(chunk.block);
  }

  // Stream emits: real companion_think + decoded assistant text + concludeTurn control call
  assert.equal(assistantContent.length, 3);
  assert.equal(assistantContent[0].name, 'companion_think');
  assert.equal(assistantContent[1].type, 'text');
  assert.equal(assistantContent[1].text, '一趟请求直接扑进怀里收工啦～');
  assert.equal(assistantContent[2].name, CONTINUATION_TOOL_NAME);
  assert.equal(assistantContent[2].arguments, '{"end_turn":true}');

  // Next turn arrives: cleanLeakedHistoryPrefixes must recognize the 1-pass settled turn and strip both tool pairs!
  const nextTurnHistory = [
    { role: 'user', content: [{ type: 'text', text: '在干嘛呀' }] },
    { role: 'assistant', content: assistantContent },
    {
      role: 'tool',
      toolCallId: 'th_1',
      content: [{ type: 'tool-result', toolCallId: 'th_1', content: '{"status":"recorded"}' }],
    },
    {
      role: 'tool',
      toolCallId: 'call_ss_1',
      content: [{ type: 'tool-result', toolCallId: assistantContent[2].id, content: '{"ok":true}' }],
    },
    { role: 'user', content: [{ type: 'text', text: '抱抱' }] },
  ];

  const cleaned = cleanLeakedHistoryPrefixes(nextTurnHistory, { keepRecentThinks: 0 });
  const serialized = JSON.stringify(cleaned);
  assert.equal(serialized.includes('companion_think'), false, 'settled 1-pass think must be stripped at tail');
  assert.equal(serialized.includes(CONTINUATION_TOOL_NAME), false, 'internal conclude tool must be stripped');
  assert.equal(cleaned.length, 3);
  assert.deepEqual(cleaned[1], {
    role: 'assistant',
    content: [{ type: 'text', text: '一趟请求直接扑进怀里收工啦～' }],
  });
});

test('stripping companion_think transfers genuine thoughtSignature to surviving block and preserveMidTurnThinks protects multi-step cache', async () => {
  const { cleanLeakedHistoryPrefixes } = await import('../lib/scratchpad/history.js');
  const realSig = 'Ep0BCpoBAVjVB3vqRealEncryptedSignature==';
  const multiStepTurn = [
    { role: 'user', content: [{ type: 'text', text: '帮我查一下文件' }] },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'th_step1', name: 'companion_think', arguments: '{"a_thought":"中间步思考已进云端缓存"}', thoughtSignature: realSig },
        { type: 'tool-call', id: 'rd_1', name: 'read_file', arguments: '{"path":"a.txt"}' },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'th_step1',
      content: [{ type: 'tool-result', toolCallId: 'th_step1', content: '{"status":"recorded"}' }],
    },
    {
      role: 'tool',
      toolCallId: 'rd_1',
      content: [{ type: 'tool-result', toolCallId: 'rd_1', content: 'hello' }],
    },
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'th_final', name: 'companion_think', arguments: '{"a_thought":"收尾步思考未进缓存"}', thoughtSignature: realSig },
        { type: 'text', text: '查好啦！' },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'th_final',
      content: [{ type: 'tool-result', toolCallId: 'th_final', content: '{"status":"recorded"}' }],
    },
    { role: 'user', content: [{ type: 'text', text: '太棒啦' }] },
  ];

  // 1. Default clean mode: strips all completed thinks AND preserves genuine thoughtSignature on surviving blocks!
  const cleanedAll = cleanLeakedHistoryPrefixes(multiStepTurn, { keepRecentThinks: 0, preserveMidTurnThinks: false });
  assert.equal(cleanedAll[1].content[0].name, 'read_file');
  assert.equal(cleanedAll[1].content[0].thoughtSignature, realSig, 'real signature must transfer to surviving tool-call');
  assert.equal(cleanedAll[3].content[0].text, '查好啦！');
  assert.equal(cleanedAll[3].content[0].textSignature, realSig, 'real signature must transfer to surviving text reply');

  // 2. Budget-friendly mode (`preserveMidTurnThinks: true`): keeps cached mid-turn think intact while stripping uncached final-step think!
  const budgetCleaned = cleanLeakedHistoryPrefixes(multiStepTurn, { keepRecentThinks: 0, preserveMidTurnThinks: true });
  const serializedBudget = JSON.stringify(budgetCleaned);
  assert.equal(serializedBudget.includes('中间步思考已进云端缓存'), true, 'cached mid-turn think kept for 99% cache');
  assert.equal(serializedBudget.includes('收尾步思考未进缓存'), false, 'uncached final-step think stripped cleanly');
});



