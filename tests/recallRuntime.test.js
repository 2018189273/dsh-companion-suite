import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecallRuntime, normalizeRecallPolicy, hasUnresolvedRecallTools, recallDistanceBytes, RECALL_SOURCE, RECALL_RECORD } from '../lib/recall/recallRuntime.js';
const clone = value => JSON.parse(JSON.stringify(value));
const bytes = value => Buffer.byteLength(value, 'utf8');
const text = message => message.content.map(b => b.text ?? '').join('\n');
const user = (id, value = id, source = {}) => ({ id, role: 'user', content: [{ type: 'text', text: value }], source: { kind: 'user', ...source } });
const assistant = (id, value = id) => ({ id, role: 'assistant', content: [{ type: 'text', text: value }], source: { kind: 'model' } });
const deepFreeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); } return value; };
function fixture(options = {}) {
  const handlers = new Map(), actual = clone(options.actual ?? []), events = clone(options.events ?? []), logs = [], writes = [], advances = [];
  const stats = { loads: 0, invalidates: 0, opens: 0, creates: 0, owned: true, publishing: false };
  let policy = { enabled: true, ...options.policy };
  const session = { id: options.sessionId ?? 'synthetic-home', header: { ...options.header }, deriveMessages: () => actual };
  const agent = { session };
  const ctx = { on: (name, cb) => { handlers.set(name, cb); return () => handlers.delete(name); }, agents: { get: id => id === session.id ? agent : undefined },
    logger: { warn: line => logs.push(line), info: line => logs.push(line) },
    sessionPersistence: { open: async () => { stats.opens++; return { read: async (offset, count) => ({ events: events.slice(offset, offset + count) }), close: async () => {} }; } } };
  const appendRecord = (_session, type, data) => {
    assert.equal(stats.publishing, false, 'record append cannot reenter event publication');
    if (options.recordFailure) throw new Error('synthetic failure');
    const event = { type, data: clone(data), ignorable: true };
    events.push(event); writes.push(event); return events.length - 1;
  };
  const dependencies = { included: () => stats.owned, isAgentLoopRequest: request => request.purpose === undefined,
    createUserMessage: value => { stats.creates++; return deepFreeze({ id: `host-random-${stats.creates}`, role: 'user', ...clone(value) }); },
    appendRecord: options.noRecordAPI ? undefined : appendRecord, readPolicy: () => policy,
    makeProvider: ({ scope }) => ({ load: async () => { stats.loads++; if (options.providerFailure) throw new Error('synthetic failure');
      if (options.load) return options.load(scope);
      return [{ id: 'observatory', version: 'v1', date: '2020-02-03', scope,
        text: 'Synthetic record: Aurora Observatory hosted a telescope workshop beside the silver dome.' }]; }, invalidate: () => stats.invalidates++ }) };
  if (!options.realCore) Object.assign(dependencies, { advance: (state, event, cards) => {
    advances.push({ ...event });
    const next = { seen: [...(state.seen ?? []), event.id], focusText: event.text === 'keep' ? state.focusText ?? '' : event.text === 'release' ? '' : `SYNTHETIC FOCUS ${event.text}` };
    return { state: next, reason: 'synthetic' };
  }, render: state => state.focusText ?? '' });
  const runtime = createRecallRuntime(ctx, { worldId: 'synthetic-world', diaryDir: 'C:/synthetic-not-read' }, { isHome: id => id === 'synthetic-home' }, dependencies);
  const dispose = runtime.start();
  const emit = event => {
    events.push(clone(event));
    stats.publishing = true;
    try { handlers.get('session/event')?.(session, event); } finally { stats.publishing = false; }
  };
  const admit = async decision => {
    for (const message of decision.messages) { if (!actual.some(m => m.id === message.id)) { actual.push(message); emit({ type: 'user/message', data: message }); } }
    await runtime.flush();
  };
  const prepare = (messages, turn = 1, step = 1, extra = {}) => runtime.prepare({ agent, turn, step, signal: new AbortController().signal, ...extra }, { kind: 'enter', messages });
  const stream = async request => {
    const output = []; let nextCalls = 0;
    async function* next() { nextCalls++; yield { type: 'synthetic-ok' }; }
    const middleware = handlers.get('llm/stream');
    const stream = middleware ? middleware({ sessionId: session.id, messages: actual, ...request }, next) : next();
    for await (const event of stream) output.push(event);
    return { output, nextCalls };
  };
  return { runtime, session, agent, stats, actual, events, logs, writes, advances, handlers, dispose, prepare, admit, emit, stream,
    setPolicy: value => { policy = { ...policy, ...value }; }, focus: decision => decision.messages.find(m => m.source?.kind === RECALL_SOURCE) };
}

test('policy is opt-in, byte-bounded, and process kill switch disables it', () => {
  assert.equal(normalizeRecallPolicy().enabled, false);
  assert.equal(normalizeRecallPolicy({ enabled: true, maxCards: 99, maxFocusBytes: 99999 }).maxFocusBytes, 3000);
  assert.equal(normalizeRecallPolicy({ enabled: true, maxCards: 99 }).maxCards, 2);
  const old = process.env.DSH_RECALL_V2; process.env.DSH_RECALL_V2 = '0';
  try { assert.equal(normalizeRecallPolicy({ enabled: true }).enabled, false); }
  finally { if (old === undefined) delete process.env.DSH_RECALL_V2; else process.env.DSH_RECALL_V2 = old; }
});

test('admission adds only a user-role focus without changing any old message or trailing runtime context', async () => {
  const prefix = deepFreeze([user('huge-memory', 'M'.repeat(40000), { kind: 'dsh-world-history' }), assistant('old')]);
  const f = fixture({ actual: prefix });
  const u = deepFreeze(user('u1', 'unique-private-cue')); const runtime = deepFreeze(user('rt', 'Time sampled synthetic', { kind: 'runtime-context' }));
  const before = JSON.stringify(f.actual); const d = await f.prepare([u, runtime]); const focus = f.focus(d);
  assert.equal(focus.role, 'user'); assert.equal(d.messages[0], u); assert.equal(d.messages[2], runtime);
  assert.equal(JSON.stringify(f.actual), before); assert.ok(bytes(text(focus)) <= 1800);
  assert.equal(f.writes.length, 1); assert.equal(f.writes[0].data.committed.cursor, null);
  await f.admit(d);
  assert.deepEqual(f.actual.slice(0, prefix.length), prefix);
  assert.equal(f.writes.at(-1).data.committed.cursor, 'u1'); assert.equal(f.writes.at(-1).data.pending, null);
  assert.equal(f.logs.some(line => line.includes('unique-private-cue') || line.includes('Time sampled')), false);
  f.dispose();
});

test('empty, tool-only, think/continue, runtime-only and automated steps do not read diaries or revive a turn', async () => {
  const f = fixture();
  for (const messages of [[], [assistant('companion_think')], [{ role: 'tool', id: 'result', toolCallId: 'call_0', content: [] }],
    [user('time', 'synthetic', { kind: 'time-context' })], [user('auto', 'synthetic', { automated: true })]]) {
    const d = await f.prepare(messages, 1, 3); assert.equal(d.messages, messages);
  }
  assert.equal(f.stats.loads, 0); assert.equal(f.stats.opens, 0); assert.equal(f.writes.length, 0);
  f.dispose();
});

test('pending retry is byte-identical and does not double-advance or reread', async () => {
  const f = fixture(); const u = user('retry'); const first = await f.prepare([u]); const second = await f.prepare([u]);
  assert.deepEqual(first, second); assert.equal(f.stats.loads, 1); assert.equal(f.advances.length, 1);
  await f.admit(second);
  const postAdmission = await f.prepare([u]); assert.equal(f.focus(postAdmission), undefined);
  f.dispose();
});

test('pending retry honors a reduced per-turn byte budget', async () => {
  const f = fixture(); const u = user('retry', 'x'.repeat(900)); const first = await f.prepare([u]); assert.ok(f.focus(first));
  f.setPolicy({ maxSnapshotBytesPerTurn: 600 });
  assert.equal(f.focus(await f.prepare([u])), undefined);
  f.dispose();
});

test('restart before admission reuses persisted proposal; after admission does not rebuild focus', async () => {
  const f = fixture(); const u = user('u1'); const d = await f.prepare([u]);
  const restarted = fixture({ events: f.events }); const retried = await restarted.prepare([u]);
  assert.deepEqual(retried, d); assert.equal(restarted.stats.loads, 0);
  await restarted.admit(retried);
  const again = fixture({ actual: restarted.actual, events: restarted.events });
  assert.equal(again.focus(await again.prepare([user('u2', 'keep')], 2)), undefined);
  assert.equal(again.advances.length, 1);
  for (const item of [f, restarted, again]) item.dispose();
});

test('crash after only input admission commits evidence but never resurrects an empty step', async () => {
  const f = fixture(); const d = await f.prepare([user('u1')]); await f.admit({ messages: [d.messages[0]] });
  const g = fixture({ actual: f.actual, events: f.events });
  assert.equal(g.focus(await g.prepare([], 1, 2)), undefined);
  const next = await g.prepare([user('u2', 'keep')], 2);
  assert.ok(g.focus(next)); assert.deepEqual(g.advances.map(x => x.id), ['u2']);
  f.dispose(); g.dispose();
});

test('retained snapshot restores cursor/state when experimental records are missing', async () => {
  const f = fixture(); const d = await f.prepare([user('u1')]); await f.admit(d);
  const g = fixture({ actual: f.actual, events: f.events.filter(e => e.type !== RECALL_RECORD) });
  assert.equal(g.focus(await g.prepare([user('u2', 'keep')], 2)), undefined);
  assert.deepEqual(g.advances.map(x => x.id), ['u2']); f.dispose(); g.dispose();
});

test('new pending claim supersedes an unadmitted proposal without retaining imaginary evidence', async () => {
  const f = fixture(); await f.prepare([user('never-admitted')]); const next = await f.prepare([user('actually-sent')]); await f.admit(next);
  assert.deepEqual(f.writes.at(-1).data.committed.state.seen, ['actually-sent']); f.dispose();
});

test('short topic follow-ups change backend state only; byte distance triggers one new snapshot', async () => {
  const f = fixture(); await f.admit(await f.prepare([user('u1')]));
  let d = await f.prepare([user('u2', 'keep')], 2); assert.equal(f.focus(d), undefined); await f.admit(d);
  f.actual.push(assistant('long-tool-output', 'x'.repeat(13000)));
  const old = JSON.stringify(f.actual); d = await f.prepare([user('u3', 'keep')], 3);
  assert.ok(f.focus(d)); assert.equal(JSON.stringify(f.actual), old);
  await f.admit(d); assert.equal(f.focus(await f.prepare([user('u4', 'keep')], 4)), undefined); f.dispose();
});

test('same turn has at most two snapshots and bounded combined bytes', async () => {
  const f = fixture(); let admittedBytes = 0;
  for (let i = 0; i < 4; i++) {
    const d = await f.prepare([user(`u${i}`, String(i).repeat(1500))], 7, i + 1); const focus = f.focus(d);
    if (focus) admittedBytes += bytes(text(focus));
    assert.equal(!!focus, i < 2); await f.admit(d);
  }
  assert.ok(admittedBytes <= 3600); assert.equal(f.actual.filter(m => m.source?.kind === RECALL_SOURCE).length, 2); f.dispose();
});

test('release marker is append-only and emitted once; disabled policy never rewrites history', async () => {
  const f = fixture(); await f.admit(await f.prepare([user('u1')]));
  const release = await f.prepare([user('u2', 'release')], 2); assert.equal(f.focus(release).source.mode, 'released'); await f.admit(release);
  const again = await f.prepare([user('u3', 'release')], 3); assert.equal(f.focus(again), undefined); await f.admit(again);
  const before = JSON.stringify(f.actual); f.setPolicy({ enabled: false }); assert.equal(f.focus(await f.prepare([user('u4')], 4)), undefined);
  assert.equal(JSON.stringify(f.actual), before); f.dispose();
});

test('successful compaction invalidates proposals and next real user refreshes absent focus; errors do not invalidate', async () => {
  const f = fixture(); await f.admit(await f.prepare([user('u1')]));
  f.emit({ type: 'compaction/end', data: { error: 'synthetic' } }); assert.equal(f.stats.invalidates, 0);
  f.actual.splice(0, f.actual.length, user('compacted', 'synthetic summary', { kind: 'compaction' }));
  f.emit({ type: 'compaction/end', data: {} }); await f.runtime.flush(); assert.equal(f.stats.invalidates, 1);
  assert.equal(f.focus(await f.prepare([], 2)), undefined);
  assert.ok(f.focus(await f.prepare([user('u2', 'keep')], 2))); f.dispose();
});

test('nonmember and delegated sessions never load new diary context', async () => {
  for (const mutation of [f => { f.stats.owned = false; }, f => { f.session.header.origin = 'subagent'; }, f => { f.session.header.delegationDepth = 1; }]) {
    const f = fixture(); mutation(f); assert.equal(f.focus(await f.prepare([user('u')])), undefined); assert.equal(f.stats.loads, 0); f.dispose();
  }
});

test('identity-bearing or mixed owner/foreign inputs never trigger private recall', async () => {
  const f = fixture(); assert.equal(f.focus(await f.prepare([user('foreign', 'x', { identity: { id: 'other-person' } })])), undefined);
  assert.equal(f.focus(await f.prepare([user('foreign2', 'x', { identity: { id: 'other-person' } }), user('local')])), undefined);
  assert.equal(f.stats.loads, 0); f.dispose();
});

test('Recall does not veto host-admitted history when a session or inherited scope differs', async () => {
  const f = fixture(); await f.admit(await f.prepare([user('u1')]));
  assert.equal(f.handlers.has('llm/stream'), false, 'optional Recall must not register a request veto');
  const inherited = deepFreeze(clone(f.actual));
  const before = JSON.stringify(inherited);
  for (const sessionId of [f.session.id, 'ordinary-branch', 'missing-agent', undefined]) {
    assert.equal((await f.stream({ sessionId, messages: inherited })).nextCalls, 1);
  }
  const changed = clone(f.actual); changed.find(m => m.source?.kind === RECALL_SOURCE).source.scope = 'foreign';
  assert.equal((await f.stream({ messages: changed })).nextCalls, 1);
  assert.equal((await f.stream({ messages: [...inherited, user('host-admitted-channel', 'x', { identity: { id: 'synthetic' } })] })).nextCalls, 1);
  assert.equal(JSON.stringify(inherited), before, 'no rewriting or re-scoping of copied messages');
  f.dispose();
});

test('missing host API, failed append and failed diary provider fail open to ordinary chat', async () => {
  for (const options of [{ noRecordAPI: true }, { recordFailure: true }, { providerFailure: true }]) {
    const f = fixture(options); const u = user('u1'); const result = await f.prepare([u]);
    assert.deepEqual(result.messages, [u]); assert.equal((await f.stream()).nextCalls, 1); f.dispose();
  }
});

test('unresolved tools suppress only the focus, not genuine user admission', async () => {
  const pending = { role: 'assistant', id: 'tool-call', content: [{ type: 'tool-call', name: 'companion_think', id: 'call1' }] };
  assert.equal(hasUnresolvedRecallTools([pending]), true);
  assert.equal(hasUnresolvedRecallTools([pending, { role: 'tool', toolCallId: 'call1' }]), false);
  const f = fixture({ actual: [pending] }); const d = await f.prepare([user('u1')]); assert.equal(f.focus(d), undefined); await f.admit(d);
  assert.equal(f.writes.at(-1).data.committed.cursor, 'u1'); f.dispose();
});

test('scope mismatch plugin records cannot restore private state', async () => {
  const f = fixture(); const d = await f.prepare([user('u1')]);
  const corrupted = clone(f.events); corrupted[0].data.scope = 'foreign';
  const g = fixture({ events: corrupted }); const d2 = await g.prepare([user('u2')]);
  assert.notEqual(f.focus(d).id, g.focus(d2).id); assert.deepEqual(g.advances.map(x => x.id), ['u2']); f.dispose(); g.dispose();
});

test('already-aborted and disposed controllers never inject', async () => {
  const f = fixture(); const controller = new AbortController(); controller.abort();
  assert.equal(f.focus(await f.prepare([user('u')], 1, 1, { signal: controller.signal })), undefined);
  f.dispose(); assert.equal(f.focus(await f.prepare([user('u')])), undefined); assert.equal(f.stats.loads, 0);
});

test('dispose during provider await does not inject late work', async () => {
  let release; const wait = new Promise(resolve => { release = resolve; });
  const f = fixture({ load: async () => { await wait; return []; } }); const job = f.prepare([user('u1')]);
  await new Promise(resolve => setImmediate(resolve)); f.dispose(); release(); assert.equal(f.focus(await job), undefined);
});

test('real core: contextual recall survives follow-up, suspends, resumes, and accepts correction without rewriting', async () => {
  const f = fixture({ realCore: true });
  const initial = await f.prepare([user('u1', 'Aurora Observatory')]); assert.match(text(f.focus(initial)), /telescope workshop/); await f.admit(initial);
  const follow = await f.prepare([user('u2', 'What happened next?')], 2); assert.equal(f.focus(follow), undefined); await f.admit(follow);
  const suspended = await f.prepare([user('u3', 'Mortgage calculator')], 3); assert.equal(f.focus(suspended).source.mode, 'released'); await f.admit(suspended);
  const resumed = await f.prepare([user('u4', 'Aurora Observatory')], 4); assert.ok(f.focus(resumed)); await f.admit(resumed);
  const old = JSON.stringify(f.actual); const corrected = await f.prepare([user('u5', 'Correction: you remembered it wrong.')], 5);
  assert.equal(f.focus(corrected).source.mode, 'released'); assert.equal(JSON.stringify(f.actual), old); await f.admit(corrected);
  assert.equal(f.focus(await f.prepare([user('u6', 'Aurora Observatory')], 6)), undefined); f.dispose();
});

test('serialized distance uses bytes, not token claims', () => {
  assert.equal(recallDistanceBytes([], null), Infinity);
  const messages = [user('a'), user('b', '中文🙂')];
  assert.equal(recallDistanceBytes(messages, 'a'), bytes(JSON.stringify(messages[1].content)));
});

test('compaction between prepare and admission retains tracking and per-turn snapshot budget', async () => {
  const f = fixture(); const prepared = await f.prepare([user('u1')]); const focus = f.focus(prepared);
  f.emit({ type: 'compaction/end', data: {} }); await f.runtime.flush();
  await f.admit(prepared);
  const committed = f.writes.at(-1).data.committed;
  assert.equal(committed.cursor, 'u1'); assert.equal(committed.last.id, focus.id); assert.equal(committed.last.turnCount, 1);
  assert.equal(f.focus(await f.prepare([user('u2', 'keep')], 1, 2)), undefined); f.dispose();
});

test('compacted pending proposals are recomputed, including after restart before admission', async () => {
  const f = fixture(); const u = user('u1'); await f.prepare([u]);
  f.emit({ type: 'compaction/end', data: {} });
  // Capture the crash window before the queued plugin record persists invalidation.
  const crashEvents = clone(f.events);
  const again = await f.prepare([u]); assert.ok(f.focus(again)); assert.equal(f.stats.loads, 2);
  const restarted = fixture({ events: crashEvents }); assert.ok(restarted.focus(await restarted.prepare([u])));
  assert.equal(restarted.stats.loads, 1); f.dispose(); restarted.dispose();
});

test('unadmitted proposal reused in a different host turn updates budget metadata', async () => {
  const f = fixture(); const u = user('u1'); await f.prepare([u], 1);
  const later = await f.prepare([u], 2); assert.equal(f.focus(later).source.turn, 2); f.dispose();
});

test('authorized same-home channel history does not block replay or later local recall', async () => {
  const f = fixture();
  await f.admit(await f.prepare([user('local-first')], 1));
  const remote = user('qq-history', 'PRIVATE_CHANNEL_BODY', { identity: { channel: 'qq', conversationType: 'private', speakerId: 'synthetic-owner' } });
  const incoming = await f.prepare([remote], 2);
  assert.equal(f.focus(incoming), undefined, 'channel input still does not trigger extra diary retrieval');
  await f.admit(incoming);
  const prior = JSON.stringify(f.actual), length = f.actual.length;
  assert.equal((await f.stream()).nextCalls, 1, 'existing host-admitted home context is usable');
  const next = await f.prepare([user('local-after-channel')], 3);
  assert.ok(f.focus(next));
  assert.equal(JSON.stringify(f.actual), prior, 'old messages were not edited');
  await f.admit(next);
  assert.equal((await f.stream()).nextCalls, 1);
  assert.equal(JSON.stringify(f.actual.slice(0, length)), prior);
  assert.ok(!JSON.stringify(f.logs).includes('PRIVATE_CHANNEL_BODY'));
  f.dispose();
});

test('restart and an alarm preserve same-home focus despite historical channel identity', async () => {
  const f = fixture();
  await f.admit(await f.prepare([user('local-first')], 1));
  await f.admit({ messages: [user('old-channel', 'synthetic', { identity: { channel: 'qq' } })] });
  const g = fixture({ actual: clone(f.actual), events: clone(f.events) });
  const alarm = user('alarm', 'synthetic alarm', { kind: 'dsh-world-life' });
  const next = await g.prepare([alarm], 3);
  assert.deepEqual(next.messages, [alarm]);
  assert.equal(g.stats.loads, 0);
  await g.admit(next);
  assert.equal((await g.stream()).nextCalls, 1);
  f.dispose(); g.dispose();
});

test('ineligible or delegated sessions skip fresh retrieval without blocking ordinary chat', async () => {
  const parent = fixture(); await parent.admit(await parent.prepare([user('local')]));
  await parent.admit({ messages: [user('channel', 'synthetic', { identity: { channel: 'qq' } })] });
  for (const mutation of [f => { f.stats.owned = false; }, f => { f.session.header.origin = 'subagent'; }, f => { f.session.header.delegationDepth = 1; }]) {
    const f = fixture({ sessionId: 'ineligible-branch', actual: parent.actual, events: parent.events });
    mutation(f);
    const before = JSON.stringify(f.actual), input = user('new-input');
    assert.deepEqual((await f.prepare([input])).messages, [input]);
    assert.equal(f.stats.loads, 0);
    assert.equal(f.writes.length, 0);
    assert.equal((await f.stream()).nextCalls, 1);
    assert.equal(JSON.stringify(f.actual), before);
    f.dispose();
  }
  parent.dispose();
});

test('ordinary world forks retrieve independently and preserve the copied prefix', async () => {
  const parent = fixture(); await parent.admit(await parent.prepare([user('parent-input')]));
  const prefix = JSON.stringify(parent.actual), parentEvents = JSON.stringify(parent.events);
  const parentFocus = parent.actual.find(m => m.source?.kind === RECALL_SOURCE);
  const scopes = new Set([parentFocus.source.scope]), ids = new Set([parentFocus.id]);
  for (const sessionId of ['branch-a', 'branch-b']) {
    const branch = fixture({ sessionId, actual: parent.actual, events: parent.events });
    const prepared = await branch.prepare([user('same-new-input', 'keep')], 2);
    const focus = branch.focus(prepared);
    assert.ok(focus, 'same-world non-home fork is eligible');
    assert.ok(!scopes.has(focus.source.scope)); scopes.add(focus.source.scope);
    assert.ok(!ids.has(focus.id)); ids.add(focus.id);
    assert.equal(focus.source.turnCount, 1, 'branch budget starts independently');
    assert.equal(branch.writes.at(-1).data.committed.cursor, null, 'parent backend was not restored');
    assert.equal(JSON.stringify(branch.actual), prefix);
    await branch.admit(prepared);
    assert.equal(JSON.stringify(branch.actual.slice(0, parent.actual.length)), prefix);
    assert.equal((await branch.stream()).nextCalls, 1);
    assert.equal(JSON.stringify(parent.actual), prefix);
    assert.equal(JSON.stringify(parent.events), parentEvents);
    branch.dispose();
  }
  parent.dispose();
});

test('fork restart ignores parent backend records and restores only its own committed state', async () => {
  const parent = fixture(); await parent.admit(await parent.prepare([user('parent-input')]));
  const copiedEvents = clone(parent.events);
  copiedEvents.push({ type: RECALL_RECORD, ignorable: true, data: {
    ...clone(parent.writes.at(-1).data), pending: null,
    committed: { state: { seen: ['parent-backend-only'], focusText: 'parent-only' }, cursor: 'private-cursor', last: null },
  } });
  const branch = fixture({ sessionId: 'branch-restart', actual: parent.actual, events: copiedEvents });
  const prepared = await branch.prepare([user('branch-input')], 2);
  assert.ok(!branch.focus(prepared).source.state.seen.includes('parent-backend-only'));
  assert.equal(branch.writes.at(-1).data.committed.cursor, null);
  await branch.admit(prepared);
  const prefix = JSON.stringify(branch.actual);
  const restored = fixture({ sessionId: branch.session.id, actual: branch.actual, events: branch.events });
  const afterRestart = await restored.prepare([user('post-restart', 'keep')], 3);
  assert.equal(restored.focus(afterRestart), undefined, 'own focus and distance survive restart');
  assert.deepEqual(restored.advances.map(event => event.id), ['post-restart']);
  assert.equal(restored.writes.at(-1).data.committed.cursor, 'branch-input');
  assert.equal(JSON.stringify(restored.actual), prefix);
  assert.equal((await restored.stream()).nextCalls, 1);
  parent.dispose(); branch.dispose(); restored.dispose();
});

test('disabled or failed Recall never blocks fork history already admitted by the host', async () => {
  const parent = fixture(); await parent.admit(await parent.prepare([user('parent-input')]));
  for (const options of [{ policy: { enabled: false } }, { providerFailure: true }, { noRecordAPI: true }, { recordFailure: true }]) {
    const branch = fixture({ ...options, sessionId: 'ordinary-branch', actual: parent.actual, events: parent.events });
    const input = user('branch-input'), before = JSON.stringify(branch.actual);
    assert.deepEqual((await branch.prepare([input], 2)).messages, [input]);
    assert.equal((await branch.stream()).nextCalls, 1);
    assert.equal(JSON.stringify(branch.actual), before);
    branch.dispose();
  }
  parent.dispose();
});
