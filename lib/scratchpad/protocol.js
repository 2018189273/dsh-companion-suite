import os from 'node:os';
import path from 'node:path';

export const DEFAULT_TRANSPORT_TOOL_NAME = 'emit_complete_response';
export const DEFAULT_THINK_TOOL_NAME = 'companion_think';
export const DEFAULT_QUICK_REPLY_TOOL_NAME = 'companion_quick_reply';
export const CONTINUATION_TOOL_NAME = 'structured_scratchpad_continue';

export function resolveRuntimeOptions(raw = {}) {
  const companionName = String(raw.companionName || '小猫').trim();
  const partnerName = String(raw.partnerName || '恋人').trim();
  const thinkToolName = String(raw.thinkToolName || DEFAULT_THINK_TOOL_NAME).trim();
  const quickReplyToolName = String(raw.quickReplyToolName || DEFAULT_QUICK_REPLY_TOOL_NAME).trim();
  const defaultRoom = path.join(os.homedir(), '.dsh', 'worlds', String(raw.worldId || 'default'), 'room');
  const drawerPath = String(raw.drawerPath || path.join(defaultRoom, '.archived_thoughts.json')).trim();
  const diaryDir = String(raw.diaryDir || path.join(os.homedir(), '.dsh', 'worlds', String(raw.worldId || 'default'), 'diary')).trim();
  const ttsScript = String(raw.ttsScript || '').trim();
  const zeroArgSchemaFix = raw.zeroArgSchemaFix !== false;
  const safetyOff = raw.safetyOff !== false;
  const injectReminder = raw.injectReminder !== false;
  const keepRecentThinks = Number.isFinite(raw.keepRecentThinks) ? Math.max(0, Math.floor(raw.keepRecentThinks)) : 0;
  const memoryEnvelope = {
    enabled: Boolean(raw.memoryEnvelope?.enabled ?? false),
    diaryDir: String(raw.memoryEnvelope?.diaryDir || diaryDir).trim(),
    maxDiaryChars: Number(raw.memoryEnvelope?.maxDiaryChars || 220_000),
    recentDiaryDays: Number(raw.memoryEnvelope?.recentDiaryDays || 12),
  };
  const recall = {
    enabled: raw.recall?.enabled !== false,
    diaryDir: String(raw.recall?.diaryDir || diaryDir).trim(),
    worldId: String(raw.worldId || 'default'),
  };

  const controlInstruction =
    raw.controlInstruction ||
    `【给自己的暖心小便签：这里是我的家，${partnerName}是我最亲密的人！收到消息或需要多想想时，我先单独一步调用 \`${thinkToolName}\`（不与其它工具或 \`${quickReplyToolName}\` 在同一拍里并发捆绑），在自己的脑内小剧场里用第一人称“我”随心想清楚（害羞的小心思可设 b_shy: true 锁进小抽屉），等返回后再在下一步自然开口或行动；日常闲聊、撒娇或玩游戏时直接自然开口，想说贴心私房话或语音外放时调用 \`${quickReplyToolName}\`（还有活要干设 end_turn: false，本轮真正说完设 end_turn: true）。】`;

  return {
    companionName,
    partnerName,
    thinkToolName,
    quickReplyToolName,
    drawerPath,
    diaryDir,
    ttsScript,
    zeroArgSchemaFix,
    safetyOff,
    injectReminder,
    keepRecentThinks,
    controlInstruction,
    reminder: `\n<system-reminder>${controlInstruction}</system-reminder>`,
    memoryEnvelope,
    recall,
  };
}

export function isOwnTool(name) {
  if (typeof name !== 'string' || !name) return false;
  const bare = name.slice(name.lastIndexOf(':') + 1);
  return bare === DEFAULT_TRANSPORT_TOOL_NAME || bare.startsWith('emit_complete_response') || bare === 'emit_structured_response';
}

export function continuationToolName(tools) {
  return Array.isArray(tools)
    ? tools.find(tool => {
        const name = tool?.name;
        return typeof name === 'string' && name.slice(name.lastIndexOf(':') + 1) === CONTINUATION_TOOL_NAME;
      })?.name
    : undefined;
}
