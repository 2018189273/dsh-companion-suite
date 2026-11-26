import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { createRecallState, advanceRecallState, renderRecallFocus } from './recallCore.js';
import { createDiaryProvider } from './recallDiary.js';

export const RECALL_SOURCE = 'dsh-world-recall-v2';
export const RECALL_RECORD = 'plugin:dsh-world/recall-v2';
const STATE_LIMIT = 16000;
const RECORD_LIMIT = 56000;
const RELEASE = '<working_memory>当前话题不需要突出使用旧回忆；此前召回片段只是当时的历史背景，不是本轮的新指令。</working_memory>';
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));
const bytes = value => Buffer.byteLength(value, 'utf8');
const boundedNumber = (value, fallback, low, high) => Number.isFinite(value) ? Math.max(low, Math.min(high, Math.floor(value))) : fallback;
const textOf = message => (message?.content ?? []).filter(block => block?.type === 'text').map(block => String(block.text ?? '')).join('\n');
// Identity-bearing users may be group/remote participants, not the home owner.
const foreignUser = message => message?.role === 'user' && message.source?.kind === 'user' && !!message.source.identity;
const realUser = message => message?.role === 'user' && message.source?.kind === 'user' && !message.source.identity && message.source.automated !== true;

export function normalizeRecallPolicy(value = {}) {
  return Object.freeze({
    enabled: value.enabled === true && process.env.DSH_RECALL_V2 !== '0',
    maxFocusBytes: boundedNumber(value.maxFocusBytes, 1800, 600, 3000),
    refreshAfterBytes: boundedNumber(value.refreshAfterBytes, 12000, 3000, 48000),
    maxSnapshotsPerTurn: boundedNumber(value.maxSnapshotsPerTurn, 2, 1, 2),
    maxSnapshotBytesPerTurn: boundedNumber(value.maxSnapshotBytesPerTurn, 3600, 600, 6000),
    maxCards: boundedNumber(value.maxCards, 2, 1, 2),
  });
}

/** The kill switch changes only future admission, never rewrites old context. */
export function createRecallPolicyReader(file = new URL('./recall-v2.json', import.meta.url)) {
  let checked = 0, stamp = '', cached = normalizeRecallPolicy();
  return () => {
    if (process.env.DSH_RECALL_V2 === '0') return normalizeRecallPolicy();
    if (Date.now() - checked < 2000) return cached;
    checked = Date.now();
    try {
      const info = statSync(file);
      if (!info.isFile() || info.size > 8192) throw new Error('policy-size');
      const nextStamp = `${info.mtimeMs}:${info.size}`;
      if (stamp !== nextStamp) {
        cached = normalizeRecallPolicy(JSON.parse(readFileSync(file, 'utf8')));
        stamp = nextStamp;
      }
    } catch { stamp = ''; cached = normalizeRecallPolicy(); }
    return cached;
  };
}

/** Conservative: an extra context message must not split outstanding calls/results. */
export function hasUnresolvedRecallTools(messages) {
  const pending = new Set();
  for (const message of messages ?? []) {
    if (message?.role === 'assistant') {
      for (const block of message.content ?? []) {
        if (block?.type === 'tool-call' || block?.type === 'toolCall') {
          const id = block.id ?? block.callId;
          if (typeof id !== 'string' || !id) return true;
          pending.add(id);
        }
      }
    } else if (message?.role === 'tool' || message?.role === 'toolResult') {
      const id = message.toolCallId ?? message.source?.callId;
      if (typeof id === 'string') pending.delete(id);
    }
  }
  return pending.size !== 0;
}

/** Exact serialized bytes, NOT a tokenizer or a billed-uncached-token estimate. */
export function recallDistanceBytes(messages, snapshotId) {
  if (!snapshotId) return Infinity;
  const index = messages.findIndex(message => message.id === snapshotId);
  if (index < 0) return Infinity;
  let size = 0;
  for (let i = index + 1; i < messages.length; i++) {
    size += bytes(JSON.stringify(messages[i].content ?? []));
    if (size > 96000) return size;
  }
  return size;
}

function isState(value) {
  try { return !!value && typeof value === 'object' && !Array.isArray(value) && bytes(JSON.stringify(value)) <= STATE_LIMIT; }
  catch { return false; }
}
function snapshotOf(message) {
  const source = message.source;
  return { id: message.id, hash: digest(textOf(message)), mode: source.mode,
    turn: source.turn, size: bytes(textOf(message)), turnBytes: source.turnBytes, turnCount: source.turnCount };
}
function stableUuid(value) {
  const h = digest(value);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * No filesystem conversation store and no network: backend snapshots are ignorable,
 * non-surface host plugin records. Every model-visible focus is append-only.
 * The host supplies its API functions so tests need no installed DSH dependency.
 */
export function createRecallRuntime(ctx, config, world, dependencies = {}) {
  const { included = () => false, createUserMessage, appendRecord } = dependencies;
  const readPolicy = dependencies.readPolicy ?? createRecallPolicyReader();
  const makeProvider = dependencies.makeProvider ?? createDiaryProvider;
  const advance = dependencies.advance ?? advanceRecallState;
  const render = dependencies.render ?? renderRecallFocus;
  const entries = new WeakMap();
  const jobs = new Set();
  const warned = new Set();
  let disposed = false;
  const scopeOf = session => digest(`${config.worldId ?? 'default'}\0${session.id}`);
  // Eligibility gates NEW diary retrieval only. World membership comes from the
  // host; an ordinary fork need not be the world's single home session.
  const eligibleForRecall = session => {
    try {
      return !!session && included(session)
        && session.header?.origin !== 'subagent' && (session.header?.delegationDepth ?? 0) === 0;
    } catch { return false; }
  };
  function notice(code) {
    if (warned.has(code)) return;
    warned.add(code);
    ctx.logger?.warn?.(`dsh-world recall-v2: ${code}; no historical message was changed.`);
  }
  function get(session) {
    if (!eligibleForRecall(session)) return null;
    let entry = entries.get(session);
    if (!entry) {
      entry = { scope: scopeOf(session), committed: { state: createRecallState(), cursor: null, last: null },
        pending: null, ready: false, failed: false, scheduled: false, provider: null };
      entries.set(session, entry);
    }
    return entry;
  }
  function persist(session, entry) {
    if (disposed || entry.failed) return false;
    if (typeof appendRecord !== 'function') { entry.failed = true; notice('host-record-api-unavailable'); return false; }
    const data = { schema: 1, scope: entry.scope, committed: entry.committed, pending: entry.pending };
    if (bytes(JSON.stringify(data)) > RECORD_LIMIT) { entry.failed = true; notice('state-budget-exceeded'); return false; }
    try { appendRecord(session, RECALL_RECORD, clone(data)); return true; }
    catch { entry.failed = true; notice('state-commit-failed'); return false; }
  }
  function schedulePersist(session, entry) {
    if (entry.scheduled || disposed || entry.failed) return;
    entry.scheduled = true;
    // session/event runs inside publication: never append a plugin record reentrantly.
    const job = Promise.resolve().then(() => { entry.scheduled = false; persist(session, entry); });
    jobs.add(job); job.finally(() => jobs.delete(job));
  }
  function acceptPending(entry, message) {
    const pending = entry.pending;
    if (!pending) return false;
    if (pending.ids.includes(message.id) && !pending.admitted.includes(message.id)) pending.admitted.push(message.id);
    if (message.id === pending.message?.id) pending.focusAdmitted = true;
    if (!pending.ids.every(id => pending.admitted.includes(id))) return false;
    entry.committed.state = clone(pending.nextState);
    entry.committed.cursor = pending.ids.at(-1);
    if (pending.focusAdmitted && pending.message) entry.committed.last = snapshotOf(pending.message);
    if (!pending.message || pending.focusAdmitted) entry.pending = null;
    return true;
  }
  function replay(session, event) {
    const entry = get(session);
    if (!entry) return;
    if (event.type === RECALL_RECORD && event.ignorable === true) {
      const data = event.data;
      if (data?.schema !== 1 || data.scope !== entry.scope || !isState(data.committed?.state)) return;
      if (bytes(JSON.stringify(data)) > RECORD_LIMIT) return;
      const pending = data.pending;
      if (pending && (!Array.isArray(pending.ids) || pending.ids.length > 32 || !pending.ids.every(id => typeof id === 'string')
        || !Array.isArray(pending.admitted) || !isState(pending.nextState)
        || (pending.message && (pending.message.source?.kind !== RECALL_SOURCE || pending.message.source?.scope !== entry.scope)))) return;
      entry.committed = clone(data.committed);
      entry.pending = pending ? clone(pending) : null;
    } else if (event.type === 'compaction/end' && event.data?.error === undefined) {
      if (entry.pending) entry.pending.invalidated = true;
    } else if (event.type === 'user/message') {
      if (acceptPending(entry, event.data)) return;
      const source = event.data?.source;
      // A retained focus can restore its state if the experimental record was lost.
      if (source?.kind === RECALL_SOURCE && source.schema === 1 && source.scope === entry.scope && isState(source.state)) {
        entry.committed = { state: clone(source.state), cursor: source.cursor, last: snapshotOf(event.data) };
      }
    }
  }
  function restored(session) {
    const entry = get(session);
    if (!entry) return;
    entry.ready = true;
    // Input may have committed just before a crash but its planned focus did not.
    // Commit the real input state; never revive an otherwise finished empty step.
    if (entry.pending?.ids.every(id => entry.pending.admitted.includes(id))) {
      entry.committed.state = clone(entry.pending.nextState);
      entry.committed.cursor = entry.pending.ids.at(-1);
      if (entry.pending.focusAdmitted && entry.pending.message) entry.committed.last = snapshotOf(entry.pending.message);
      entry.pending = null;
    }
  }
  async function ensureReady(session, entry) {
    if (entry.ready) return;
    if (!entry.loading) entry.loading = (async () => {
      const handle = await ctx.sessionPersistence.open(session.id, 'read');
      try {
        for (let offset = 0;; offset += 256) {
          const { events } = await handle.read(offset, 256);
          if (!events.length) break;
          for (const event of events) replay(session, event);
        }
      } finally { await handle.close(); }
      restored(session);
    })();
    await entry.loading;
  }
  function insertFocus(decision, message) {
    if (!message || decision.messages.some(item => item.id === message.id)) return decision;
    let after = -1;
    for (let i = 0; i < decision.messages.length; i++) if (realUser(decision.messages[i])) after = i;
    if (after < 0) return decision;
    return { ...decision, messages: [...decision.messages.slice(0, after + 1), message, ...decision.messages.slice(after + 1)] };
  }
  async function prepare(payload, decision) {
    const { agent, signal, turn = 0, step = 1 } = payload;
    const session = agent?.session;
    if (disposed || signal?.aborted || decision?.kind !== 'enter' || !eligibleForRecall(session)) return decision;
    const users = (decision.messages ?? []).filter(realUser);
    // Do not turn a completed step into another request; tools/quick replies aren't cues.
    if (!users.length || users.length > 32 || decision.messages.some(foreignUser)) return decision;
    const policy = normalizeRecallPolicy(readPolicy());
    if (!policy.enabled) return decision;
    const entry = get(session);
    if (!entry || entry.failed || typeof createUserMessage !== 'function') return decision;
    if (typeof appendRecord !== 'function') { notice('host-record-api-unavailable'); return decision; }
    try {
      await ensureReady(session, entry);
      if (disposed || signal?.aborted || !eligibleForRecall(session)) return decision;
      const actual = session.deriveMessages();
      // Prior channel messages are history; access and admission are owned by DSH.
      const actualIds = new Set(actual.filter(realUser).map(message => message.id));
      const fresh = users.filter(message => !actualIds.has(message.id));
      if (!fresh.length) return decision;
      const ids = fresh.map(message => message.id);
      if (entry.pending && !entry.pending.invalidated && JSON.stringify(entry.pending.ids) === JSON.stringify(ids)
        && (!entry.pending.message || entry.pending.message.source.turn === turn)) {
        const candidate = entry.pending.message;
        if (hasUnresolvedRecallTools(actual) || bytes(textOf(candidate)) > policy.maxFocusBytes
          || (candidate && (candidate.source.turnBytes > policy.maxSnapshotBytesPerTurn
            || candidate.source.turnCount > policy.maxSnapshotsPerTurn))) return decision;
        return insertFocus(decision, entry.pending.message);
      }
      // A different inbox claim invalidates only an unadmitted proposal, never history.
      entry.pending = null;
      const directory = config.diaryDir || world?.prompt?.life?.diaryDir;
      if (typeof directory !== 'string' || !isAbsolute(directory)) { notice('diary-directory-unavailable'); return decision; }
      entry.provider ??= makeProvider({ directory, scope: entry.scope });
      const loadedCards = await entry.provider.load();
      const cards = Array.isArray(loadedCards) ? loadedCards.filter(card => card?.scope === entry.scope) : [];
      if (disposed || signal?.aborted || !eligibleForRecall(session)) return decision;
      let state = clone(entry.committed.state);
      let reason = 'unchanged';
      // Catch up only real, committed user inputs following the last committed cursor.
      // This covers disabled intervals without replaying a whole 400K memory block.
      const real = actual.filter(realUser);
      const cursorIndex = entry.committed.cursor ? real.findIndex(message => message.id === entry.committed.cursor) : -1;
      const backlog = cursorIndex >= 0 ? real.slice(cursorIndex + 1) : real.slice(-8);
      for (const message of [...backlog, ...fresh]) {
        const update = advance(state, { id: message.id, text: textOf(message) }, cards, policy);
        state = update.state; reason = update.reason;
        if (!isState(state)) throw new Error('state-budget');
      }
      let text = render(state, cards, policy);
      if (typeof text !== 'string' || bytes(text) > policy.maxFocusBytes) throw new Error('focus-budget');
      const last = entry.committed.last;
      const mode = text ? 'active' : 'released';
      if (!text && last?.mode === 'active') text = RELEASE;
      const sameTurn = last?.turn === turn;
      const turnCount = sameTurn ? Number(last.turnCount ?? 0) : 0;
      const turnBytes = sameTurn ? Number(last.turnBytes ?? 0) : 0;
      const needs = !!text && (digest(text) !== last?.hash || (mode === 'active'
        && recallDistanceBytes([...actual, ...decision.messages], last?.id) >= policy.refreshAfterBytes));
      let message = null;
      if (needs && turnCount < policy.maxSnapshotsPerTurn && turnBytes + bytes(text) <= policy.maxSnapshotBytesPerTurn
        && !hasUnresolvedRecallTools(actual)) {
        const source = { kind: RECALL_SOURCE, schema: 1, scope: entry.scope, form: 'working-memory', mode,
          state: clone(state), cursor: ids.at(-1), turn, step, turnCount: turnCount + 1, turnBytes: turnBytes + bytes(text) };
        const created = createUserMessage({ content: [{ type: 'text', text }], source });
        message = Object.freeze({ ...created, id: stableUuid(`${entry.scope}|${JSON.stringify(ids)}|${last?.id ?? ''}|${digest(text)}`) });
      }
      entry.pending = { ids, admitted: [], nextState: clone(state), message, focusAdmitted: false, reason: String(reason).slice(0, 64) };
      // Store the proposal before admission, but do NOT commit its state yet.
      if (!persist(session, entry)) { entry.pending = null; return decision; }
      return insertFocus(decision, message);
    } catch { notice('recall-preparation-failed'); return decision; }
  }
  function start() {
    const disposers = [];
    disposers.push(ctx.on('session/event', (session, event) => {
      const entry = entries.get(session);
      if (!entry || entry.failed) return;
      if (event.type === 'user/message' && acceptPending(entry, event.data)) {
        if (event.data.source?.kind === RECALL_SOURCE) {
          ctx.logger?.info?.(`dsh-world recall-v2 ${JSON.stringify({ stage: 'admitted', scope: entry.scope.slice(0, 12),
            bytes: bytes(textOf(event.data)), hash: digest(textOf(event.data)).slice(0, 16), turn: event.data.source.turn,
            step: event.data.source.step, mode: event.data.source.mode })}`);
        }
        schedulePersist(session, entry);
      } else if (event.type === 'compaction/end' && event.data?.error === undefined) {
        // A pre-step decision may already be travelling toward host admission. Keep
        // tracking that proposal, but never reuse it for a new post-compaction prepare.
        if (entry.pending) entry.pending.invalidated = true;
        entry.provider?.invalidate();
        schedulePersist(session, entry);
      }
    }));
    disposers.push(ctx.on('agent/pre-step', async (payload, next) => prepare(payload, await next())));
    // No llm/stream guard: Recall is optional context, not a conversation ACL.
    // DSH owns history copying and access control. Retain inherited focus verbatim;
    // scope checks above isolate backend state, never veto or rewrite host history.
    return () => { disposed = true; for (const dispose of disposers.reverse()) dispose(); };
  }
  return { start, replay, restored, prepare, flush: async () => { await Promise.all([...jobs]); } };
}
