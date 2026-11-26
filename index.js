import { attachStructuredScratchpad } from './lib/scratchpad/index.js';
import { attachStandaloneRecall } from './lib/recall/index.js';
import { resolveRuntimeOptions } from './lib/scratchpad/protocol.js';

let z = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  z = mod.default;
} catch {}

export const name = 'dsh-companion-suite';
export const inject = ['llm'];

export const Config = z
  ? z.object({
      companionName: z.string().default('小猫').description('伴侣昵称（用于脑内小剧场卡片与记忆标签）'),
      partnerName: z.string().default('恋人').description('用户昵称'),
      worldId: z.string().default('default').description('世界目录标识'),
      thinkToolName: z.string().default('companion_think').description('第一人称思考工具名'),
      quickReplyToolName: z.string().default('companion_quick_reply').description('私房悄悄话/即时回复工具名'),
      drawerPath: z.string().default('').description('害羞小抽屉加密存储路径（留空默认存于房间下 .archived_thoughts.json）'),
      diaryDir: z.string().default('').description('按天日记目录（YYYY-MM-DD.md）'),
      ttsScript: z.string().default('').description('可选：本地语音播报脚本绝对路径'),
      zeroArgSchemaFix: z.boolean().default(true).description('自动修复无参工具空 Schema 导致的代理网关 HTTP 400 伪报错'),
      safetyOff: z.boolean().default(true).description('原生协议请求自动规范化可选配置参数'),
      injectReminder: z.boolean().default(true).description('注入轻量第一人称思考与回复便签'),
      keepRecentThinks: z.number().default(0).description('发往模型时保留最近几轮已完成回合的 companion_think 原文（默认 0：当前回合进行中完整保留，回合一结束立即在队尾无痕剥除，确保历史前缀 100% 静态不炸 99% 热缓存）'),
      memoryEnvelope: z
        .object({
          enabled: z.boolean().default(false).description('开启「<session-seed> 第一条 User 静态记忆种子（自述＋近 12 篇完整日记＋纯文字历史）」连续记忆，告别大 Assistant 块合成历史带来的失忆道歉'),
          diaryDir: z.string().default(''),
          maxDiaryChars: z.number().default(220000),
          recentDiaryDays: z.number().default(12),
        })
        .default({ enabled: false }),
      recall: z
        .object({
          enabled: z.boolean().default(true).description('开启独立词法潜意识日记闪回（若未由 dsh-world 托管时自动生效）'),
          diaryDir: z.string().default(''),
        })
        .default({ enabled: true }),
    })
  : undefined;

export function apply(ctx, config = {}) {
  const opts = resolveRuntimeOptions(config);
  let disposeScratchpad = () => {};
  let disposeRecall = () => {};

  if (ctx.llm) {
    disposeScratchpad = attachStructuredScratchpad(ctx, opts);
  } else if (typeof ctx.inject === 'function') {
    ctx.inject(['llm'], subCtx => {
      disposeScratchpad = attachStructuredScratchpad(subCtx, opts);
    });
  }

  if (opts.recall.enabled) {
    ctx.inject(['sessionPersistence'], async subCtx => {
      // Avoid double-injection if host's dsh-world already runs recall-v2 on this profile.
      try {
        if (subCtx.registry && [...subCtx.registry.keys()].some(p => p?.name === 'dsh-world')) {
          return;
        }
      } catch {}
      disposeRecall = await attachStandaloneRecall(subCtx, {
        worldId: opts.recall.worldId,
        diaryDir: opts.recall.diaryDir,
      });
    });
  }

  ctx.effect(
    () => () => {
      try {
        disposeRecall?.();
      } finally {
        disposeScratchpad?.();
      }
    },
    'dsh-companion-suite',
  );
}

export * from './lib/scratchpad/index.js';
export * from './lib/recall/index.js';
