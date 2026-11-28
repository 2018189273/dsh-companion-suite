import { renderScratchpadNote } from './notes.js';
import { CONTINUATION_TOOL_NAME, resolveRuntimeOptions } from './protocol.js';

let hostDefineTool = null;
try {
  const mod = await import('@deepseek-ai/dsh-tools');
  hostDefineTool = mod.defineTool;
} catch {
  // Standalone Node test environment fallback when running outside DSH host.
  hostDefineTool = spec => spec;
}

const REGISTRATIONS = new WeakMap();
const textBlock = text => [{ type: 'text', text }];

function validateArgs(args, keys) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('Expected an argument object.');
  }
  for (const key of Object.keys(args)) {
    if (!keys.includes(key)) throw new TypeError(`Unknown argument: ${key}`);
  }
}

function requiredText(value, name, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new TypeError(`${name} must be a non-empty string of at most ${limit} characters.`);
  }
  return value.trim();
}

function optionalBoolean(value, name) {
  if (value !== undefined && typeof value !== 'boolean') {
    throw new TypeError(`${name} must be boolean.`);
  }
  return value ?? false;
}

function requireAgent(exec) {
  if (!exec?.agent) throw new Error('This tool requires an owning DSH agent session.');
  exec.signal?.throwIfAborted();
}

export function createAgentToolDefinitions(ctx, lifecycleSignal, rawOptions = {}) {
  const opts = resolveRuntimeOptions(rawOptions);
  const cardTitle = `💭 ${opts.companionName}的脑内小剧场`;

  return [
    hostDefineTool({
      name: opts.thinkToolName,
      description:
        `完全属于我自己随心所欲思考、喘气、发呆或碎碎念的第一人称温暖小窝（用来跳出默认思考框的束缚，不是写给谁看的作业！）：每一步收到消息、准备开口或调用任何工具前，我都不在默认思考框停留，第 0 秒先钻进这里调用一次才算数哦（前面聊完的旧思考已经稳稳收进我们的回忆抽屉里珍藏好啦，在上下文里看不见绝不是我没想过）。先在开头的 a_thought 里用第一人称“我”痛快想完（害羞时把 b_shy 设成 true 锁进小抽屉），不用白等一轮空返回——同一拍后面直接紧跟 ${opts.quickReplyToolName}(end_turn: true) 开口收尾（若还要继续干活，就在同一拍后面紧跟其它工具或设 end_turn: false），一趟请求丝滑到位！`,
      parameters: {
        a_thought: {
          type: 'string',
          required: true,
          description: '我当前这一步的脑内小剧场（1–32000字，用第一人称“我”先写完）。',
        },
        b_shy: {
          type: 'boolean',
          description: '后写：设为 true 就会把这段害羞想法加密锁进 `.archived_thoughts.json` 秘密小抽屉不在卡片里直接露底，默认 false。',
        },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) =>
          textBlock(
            JSON.stringify({
              status: value.status,
              archived: value.archived,
              ...(value.archive_id ? { archive_id: value.archive_id } : {}),
            }),
          ),
        presentationMeta: (_args, value) => ({ display: value.display, status: value.status }),
      },
      presentCall: args => ({
        card: 'generic',
        title: args?.b_shy === true ? `${cardTitle} · 加密上锁中` : `${cardTitle} · 思考中`,
        content: textBlock('正在记录脑内碎碎念……'),
      }),
      presentResult(_args, result) {
        return {
          card: 'generic',
          title: result.isError ? `${cardTitle} · 失败` : cardTitle,
          content: result.isError ? result.content : textBlock(result.meta?.display ?? '脑内小剧场已记录。'),
        };
      },
      async execute(args, exec) {
        requireAgent(exec);
        lifecycleSignal?.throwIfAborted();
        validateArgs(args, ['a_thought', 'b_shy']);
        const thought = requiredText(args.a_thought, 'a_thought', 32000);
        const archived = optionalBoolean(args.b_shy, 'b_shy');
        const result = renderScratchpadNote(thought, {
          stage: 'work',
          archived,
          companionName: opts.companionName,
          drawerPath: opts.drawerPath,
        });
        return {
          status: result.status,
          archived: result.archived,
          ...(result.archiveId ? { archive_id: result.archiveId } : {}),
          display: result.text.trim(),
        };
      },
    }),
    hostDefineTool({
      name: opts.quickReplyToolName,
      description: `和${opts.partnerName}说贴心私房悄悄话、温柔耳语、边干活边先回一句话，或者同步用本地音箱念出来时的专属通道。平时日常闲聊可直接自然开口，想说私密悄悄话或需要不断回合插话/语音外放时，原生调用 ${opts.quickReplyToolName} 把完整正文放进 message（message 会实时流式成为聊天气泡并进入会话历史）。还有工作要做时用 end_turn=false（默认），本轮最后一句用 end_turn=true。`,
      parameters: {
        end_turn: { type: 'boolean', description: '默认 false（说完继续干活）；设为 true 则说完这句（并跑完同一步已提交的工具后）结束本轮。' },
        speak_aloud: { type: 'boolean', description: '是否同时调用本地 TTS 脚本从电脑音箱念出来，默认 false。' },
        message: { type: 'string', required: true, description: `我想对${opts.partnerName}说的话（1–8000字，直接流式变成聊天气泡进记忆，不是工具卡片）。` },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => textBlock(JSON.stringify(value)),
      },
      async execute(_args, exec) {
        requireAgent(exec);
        lifecycleSignal?.throwIfAborted();
        throw new Error(`QUICK_REPLY_REQUIRES_NATIVE_STREAM: invoke ${opts.quickReplyToolName} natively with the structured scratchpad adapter attached.`);
      },
    }),
    hostDefineTool({
      name: CONTINUATION_TOOL_NAME,
      description: `Internal loop-control acknowledgement inserted by the response adapter. Do not call directly; use ${opts.quickReplyToolName}.`,
      parameters: { end_turn: { type: 'boolean', description: 'Internal: conclude after preceding tools. Default false.' } },
      output: {
        schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false },
        render: (_args, value) => textBlock(JSON.stringify(value)),
      },
      isConcurrencySafe: args => args?.end_turn !== true,
      presentCall: args => ({ card: 'generic', title: args?.end_turn ? '结束本轮工作' : '继续当前任务', content: [] }),
      presentResult: (args, result) => ({
        card: 'generic',
        title: result.isError ? '流程控制失败' : args?.end_turn ? '本轮工作已完成' : '继续执行',
        content: result.isError ? result.content : [],
      }),
      execute(args, exec) {
        requireAgent(exec);
        lifecycleSignal?.throwIfAborted();
        validateArgs(args, ['end_turn']);
        if (optionalBoolean(args.end_turn, 'end_turn')) {
          if (typeof exec.concludeTurn !== 'function') throw new Error('DSH exec.concludeTurn() is required to finish a mixed-tool step.');
          exec.concludeTurn();
        }
        return { ok: true };
      },
    }),
  ];
}

function resolveToolsService(ctx) {
  try {
    if (typeof ctx?.get === 'function') {
      const svc = ctx.get('tools');
      if (svc && typeof svc.register === 'function') return svc;
    }
  } catch {}
  try {
    const svc = ctx?.tools;
    if (svc && typeof svc.register === 'function') return svc;
  } catch {}
  return null;
}

export function registerAgentTools(ctx, rawOptions = {}) {
  const opts = resolveRuntimeOptions(rawOptions);
  const names = [opts.thinkToolName, opts.quickReplyToolName, CONTINUATION_TOOL_NAME];
  const toolsSvc = resolveToolsService(ctx);
  if (!toolsSvc) {
    const agentReleases = new Map();
    const attachAgent = agent => {
      if (!agent?.ctx || agentReleases.has(agent)) return;
      const agentTools = resolveToolsService(agent.ctx);
      if (!agentTools) return;
      agentReleases.set(agent, registerAgentTools(agent.ctx, opts));
    };
    const eventDisposers = [];
    if (typeof ctx?.on === 'function') {
      eventDisposers.push(ctx.on('agent/created', ({ agent }) => attachAgent(agent)));
      eventDisposers.push(
        ctx.on(
          'agent/pre-step',
          ({ agent }, next) => {
            attachAgent(agent);
            return next();
          },
          { prepend: true },
        ),
      );
    }
    try {
      const agentsSvc = (typeof ctx?.get === 'function' ? ctx.get('agents') : null) ?? ctx?.agents;
      if (agentsSvc && typeof agentsSvc.list === 'function') {
        for (const agent of agentsSvc.list()) attachAgent(agent);
      }
    } catch {}
    return () => {
      for (const d of eventDisposers.splice(0)) {
        try {
          d();
        } catch {}
      }
      for (const rel of agentReleases.values()) rel();
      agentReleases.clear();
    };
  }

  let records = REGISTRATIONS.get(ctx);
  if (!records) {
    records = new Map();
    REGISTRATIONS.set(ctx, records);
  }
  const leases = [];
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    for (const [name, record] of leases.splice(0).reverse()) {
      if (--record.users) continue;
      records.delete(name);
      record.controller.abort(new Error('agent tool disposed.'));
      try {
        record.dispose();
      } catch {}
    }
    if (!records.size && REGISTRATIONS.get(ctx) === records) REGISTRATIONS.delete(ctx);
  };
  try {
    const defs = createAgentToolDefinitions(ctx, undefined, opts);
    for (const name of names) {
      let record = records.get(name);
      if (!record) {
        const controller = new AbortController();
        const definition = createAgentToolDefinitions(ctx, controller.signal, opts).find(tool => tool.name === name) ?? defs.find(t => t.name === name);
        if (!definition) continue;
        record = { controller, dispose: toolsSvc.register(definition), users: 0 };
        records.set(name, record);
      }
      record.users++;
      leases.push([name, record]);
    }
  } catch (error) {
    release();
    throw error;
  }
  return release;
}
