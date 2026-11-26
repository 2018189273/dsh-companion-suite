import { injectTransportOptions } from './transport.js';
import { rewriteDshStream } from './stream.js';

const RETRYABLE_ERROR = /MALFORMED_RESPONSE|MALFORMED_FUNCTION_CALL|does not support reasoning effort/i;

export async function* streamWithEnvelopeFallback(origStreamFn, baseOptions, providerName = '', streamOptions = {}) {
  let committed = false;
  let retryMessage = '';
  const pending = [];
  try {
    for await (const chunk of rewriteDshStream(origStreamFn(baseOptions), streamOptions)) {
      const message = chunk?.reason?.failure?.message ?? '';
      if (
        !committed &&
        chunk?.type === 'finish' &&
        chunk.reason?.kind === 'error' &&
        RETRYABLE_ERROR.test(message)
      ) {
        retryMessage = String(message);
        break;
      }
      if (!committed) {
        pending.push(chunk);
        committed =
          (chunk?.type === 'text-delta' && Boolean(chunk.text)) ||
          chunk?.type === 'tool-call-delta' ||
          chunk?.type === 'block-end' ||
          chunk?.type === 'finish';
        if (committed) yield* pending.splice(0);
      } else yield chunk;
    }
  } catch (error) {
    const message = String(error?.message ?? error);
    if (committed || !RETRYABLE_ERROR.test(message)) throw error;
    retryMessage = message;
  }
  if (!retryMessage) {
    yield* pending;
    return;
  }
  let retryOptions;
  if (/does not support reasoning effort/i.test(retryMessage)) {
    const { reasoningEffort: _removed, ...withoutEffort } = baseOptions;
    retryOptions = withoutEffort;
  } else {
    const isMalformed = /MALFORMED/i.test(retryMessage);
    retryOptions = isMalformed
      ? (injectTransportOptions(baseOptions, false, providerName, streamOptions.noteMemory, streamOptions.runtimeOptions) ?? baseOptions)
      : (injectTransportOptions(baseOptions, true, providerName, streamOptions.noteMemory, streamOptions.runtimeOptions) ?? baseOptions);
  }
  yield* rewriteDshStream(origStreamFn(retryOptions), streamOptions);
}
