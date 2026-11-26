/** Validate a completed native quick reply; text streaming never decides turn control. */
export function parseQuickReply(args, toolName = 'companion_quick_reply') {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError(`${toolName} requires complete JSON arguments.`);
  }
  for (const key of Object.keys(args)) {
    if (!['message', 'end_turn', 'speak_aloud'].includes(key)) {
      throw new TypeError(`Unsupported ${toolName} argument: ${key}. Use end_turn to finish.`);
    }
  }
  if (typeof args.message !== 'string' || !args.message.trim() || args.message.length > 8000) {
    throw new TypeError('message must be a non-empty string of at most 8000 characters.');
  }
  for (const key of ['end_turn', 'speak_aloud']) {
    if (args[key] !== undefined && typeof args[key] !== 'boolean') throw new TypeError(`${key} must be boolean.`);
  }
  return { message: args.message, endTurn: args.end_turn ?? false, speakAloud: args.speak_aloud ?? false };
}
