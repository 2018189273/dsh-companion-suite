import { saveArchivedThoughtToDrawer } from './archive.js';

export function renderScratchpadNote(
  thought,
  { stage = 'final', archived = false, companionName = '小猫', drawerPath, throwOnArchiveError = false } = {},
) {
  const text = typeof thought === 'string' ? thought.trim().replace(/\r\n?/g, '\n') : '';
  if (!text) {
    return { text: '', archived: false, status: 'empty' };
  }
  if (!archived) {
    const quoted = text
      .split('\n')
      .map(line => '> ' + line)
      .join('\n');
    const title = stage === 'work' ? '💭 **【Agent Work Note】**' : `💭 **【${companionName}的脑内小剧场】**`;
    return {
      text: `> ${title}\n${quoted}\n\n`,
      archived: false,
      status: 'recorded',
    };
  }
  const lockId = saveArchivedThoughtToDrawer(text, { drawerPath, throwOnError: throwOnArchiveError });
  return {
    text: `> 🙈 **【Encrypted Note Archive ${lockId}】** *这一条脑内小剧场太害羞啦（共 ${text.length} 字），已被上锁藏进秘密小抽屉！*\n\n`,
    archived: true,
    status: 'recorded',
    archiveId: lockId,
  };
}
