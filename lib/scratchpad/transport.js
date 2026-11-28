import { cleanLeakedHistoryPrefixes } from './history.js';
import { buildContinuousMemoryEnvelope, chainGoogleSafetyPayload } from './memoryEnvelope.js';
import { CONTINUATION_TOOL_NAME, continuationToolName, isOwnTool, resolveRuntimeOptions } from './protocol.js';

const INJECTED_OPTIONS = new WeakMap();

export function registeredContinuationToolName(options) {
  return continuationToolName((INJECTED_OPTIONS.get(options)?.original ?? options)?.tools);
}

export function normalizeZeroArgToolSchema(tool) {
  if (!tool || typeof tool !== 'object') return tool;
  const params = tool.parameters;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return tool;
  const props = params.properties;
  if (props && typeof props === 'object' && Object.keys(props).length > 0) return tool;
  // Prevents OpenAI->Gemini proxy converters (e.g. NewAPI) from turning empty
  // `{ type: "OBJECT" }` schemas into `parameters: null`, which causes HTTP 400
  // proxy_validation_error misreported as `finish_reason: "content_filter"`.
  return {
    ...tool,
    parameters: {
      ...params,
      type: typeof params.type === 'string' ? params.type : 'object',
      properties: {
        _placeholder: {
          type: 'boolean',
          description: 'Unused schema placeholder for zero-argument tool; omit when calling.',
        },
      },
    },
  };
}

export function modelFacingTools(tools, { zeroArgSchemaFix = true } = {}) {
  if (!Array.isArray(tools)) return tools;
  return tools
    .filter(
      tool =>
        !isOwnTool(tool?.name) &&
        !(typeof tool?.name === 'string' && tool.name.split(':').at(-1) === CONTINUATION_TOOL_NAME),
    )
    .map(tool => (zeroArgSchemaFix ? normalizeZeroArgToolSchema(tool) : tool))
    .sort((a, b) => (String(a?.name ?? '') < String(b?.name ?? '') ? -1 : String(a?.name ?? '') > String(b?.name ?? '') ? 1 : 0));
}

export function prepareNoteHistory(options, noteMemory, runtimeOptions = {}) {
  const opts = resolveRuntimeOptions(runtimeOptions);
  const scope = options?.purpose === undefined ? noteMemory?.scope(options?.sessionId) : undefined;
  const raw = options?.messages;
  const messages =
    options?.purpose !== undefined && Array.isArray(raw)
      ? raw.filter(message => message?.source?.kind !== 'dsh-world-recall-v2')
      : raw;
  return cleanLeakedHistoryPrefixes(messages, {
    thinkToolName: opts.thinkToolName,
    drawerPath: opts.drawerPath,
    keepRecentThinks: opts.keepRecentThinks,
    preserveMidTurnThinks: opts.preserveMidTurnThinks,
    readNote: scope ? noteMemory.reader(options.sessionId, options.messages, scope) : undefined,
    isCurrentMessage: message => Boolean(scope?.open && scope.ids.has(message.id)),
  });
}

function attachReminderToLiveUser(messages, opts) {
  if (!Array.isArray(messages) || !opts.injectReminder) return messages;
  let liveIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'user') continue;
    if (['tool', 'dsh-world-history', 'dsh-world-recall-v2', 'time-context'].includes(message.source?.kind)) continue;
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    if (!Array.isArray(blocks) || blocks.some(block => block?.type === 'tool-result')) continue;
    const text = blocks
      .filter(block => block?.type === 'text')
      .map(block => block.text ?? '')
      .join('\n');
    if (/^(?:以下是此前交流的摘要|这是我最近\s+\d+\s+轮真实的交流)/.test(text.trimStart())) continue;
    const core = text
      .replace(/<(system-reminder|recall_focus|working_memory)>[\s\S]*?<\/\1>/g, '')
      .replace(/(?:Current runtime context\.|Time sampled while preparing turn\s+\d+,\s*step\s+\d+:)[\s\S]*$/, '')
      .trim();
    if (!core && !blocks.some(block => block?.type === 'image')) continue;
    liveIdx = i;
    break;
  }
  if (liveIdx === -1) return messages;
  const msg = messages[liveIdx];
  const blocks = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
  if (blocks.some(block => block?.type === 'text' && block.text?.includes(opts.controlInstruction))) return messages;
  const nextContent =
    typeof msg.content === 'string' ? msg.content + opts.reminder : [...msg.content, { type: 'text', text: opts.reminder }];
  const copy = messages.slice();
  copy[liveIdx] = { ...msg, content: nextContent };
  return copy;
}

export function injectTransportOptions(options, useCloakTool = true, _providerName = '', noteMemory, runtimeOptions = {}) {
  if (!options || typeof options !== 'object') return null;
  const opts = resolveRuntimeOptions(runtimeOptions);
  const scope = noteMemory?.scope(options.sessionId);
  const previous = INJECTED_OPTIONS.get(options);
  if (previous) {
    if (useCloakTool && previous.scope === scope) return options;
    options = previous.original;
  }
  if (options.purpose !== undefined || !options.sessionId) return null;
  const existingTools = Array.isArray(options.tools) ? options.tools : [];
  if (existingTools.length === 0) return null;

  let messages = prepareNoteHistory(options, noteMemory, opts);
  let system = options.system;
  if (opts.memoryEnvelope.enabled) {
    const wrapped = buildContinuousMemoryEnvelope({
      system,
      messages,
      sessionId: options.sessionId,
      runtimeOptions: opts,
    });
    system = wrapped.system;
    messages = wrapped.messages;
  }

  const tools = modelFacingTools(existingTools, { zeroArgSchemaFix: opts.zeroArgSchemaFix });
  const hasQuickReply = tools.some(
    tool => typeof tool?.name === 'string' && tool.name.split(':').at(-1) === opts.quickReplyToolName,
  );

  if (useCloakTool && hasQuickReply && opts.injectReminder) {
    const transportInstruction = `${opts.controlInstruction}\n${opts.reminder}`;
    if (typeof system === 'string' && system.length) {
      if (!system.includes(opts.controlInstruction)) system += `\n\n${transportInstruction}`;
    } else if (
      Array.isArray(messages) &&
      (messages[0]?.role === 'system' || messages[0]?.role === 'developer') &&
      Array.isArray(messages[0].content)
    ) {
      const first = messages[0];
      const hasControl = first.content.some(block => block?.type === 'text' && block.text?.includes(opts.controlInstruction));
      if (!hasControl) {
        messages = [
          { ...first, content: [...first.content, { type: 'text', text: `\n\n${transportInstruction}` }] },
          ...messages.slice(1),
        ];
      }
    } else {
      system = transportInstruction;
    }
  }

  const finalMessages = useCloakTool && hasQuickReply ? attachReminderToLiveUser(messages, opts) : messages;
  const injected = {
    ...options,
    ...(system === undefined ? {} : { system }),
    timeout: 0,
    timeoutMs: 0,
    tools,
    messages: finalMessages,
    onPayload: chainGoogleSafetyPayload(options.onPayload, opts.safetyOff),
  };
  if (useCloakTool) INJECTED_OPTIONS.set(injected, { original: options, scope });
  return injected;
}
