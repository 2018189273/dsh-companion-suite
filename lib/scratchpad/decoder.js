import { renderScratchpadNote } from './notes.js';

const SIMPLE_ESCAPES = Object.freeze({
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
});
const THOUGHT_KEYS = new Set(['a_thought', 'thought']);
const ARCHIVE_KEYS = new Set(['b_shy', 'b_archive', 'archived']);

function transportArgs(raw) {
  try {
    const args = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return args && typeof args === 'object' && !Array.isArray(args) ? args : null;
  } catch {
    return null;
  }
}

function thoughtValue(args) {
  return typeof args.a_thought === 'string'
    ? args.a_thought
    : typeof args.thought === 'string'
      ? args.thought
      : '';
}

function archiveValue(args) {
  return (args.b_shy ?? args.b_archive ?? args.archived) === true;
}

export class IncrementalContentDecoder {
  constructor({ onArchivedNote, contentKey = 'content', notes = true, companionName = '小猫', drawerPath } = {}) {
    this.onArchivedNote = onArchivedNote;
    this.contentKey = contentKey;
    this.notesEnabled = notes;
    this.companionName = companionName;
    this.drawerPath = drawerPath;
  }

  state = 'init';
  key = '';
  stringKind = '';
  stringValue = '';
  escape = false;
  unicode = null;
  highSurrogate = '';
  primitive = '';
  skipDepth = 0;
  skipString = false;
  skipEscape = false;
  thought = '';
  content = '';
  archived = null;
  thoughtComplete = false;
  seenFields = new Set();
  contentCursor = 0;
  headerEmitted = false;
  headerComplete = false;
  emittedAny = false;
  finished = false;

  feed(fragment) {
    if (this.finished || typeof fragment !== 'string' || !fragment) return '';
    for (const char of fragment) this.consume(char);
    return this.drain();
  }

  consume(char) {
    if (this.state === 'error') return;
    if (this.state === 'string') {
      this.consumeString(char);
      return;
    }
    if (this.state === 'skip') {
      if (this.skipString) {
        if (this.skipEscape) this.skipEscape = false;
        else if (char === '\\') this.skipEscape = true;
        else if (char === '"') this.skipString = false;
      } else if (char === '"') this.skipString = true;
      else if (char === '{' || char === '[') this.skipDepth += 1;
      else if (char === '}' || char === ']') {
        if (--this.skipDepth === 0) this.state = 'afterValue';
      }
      return;
    }
    if (this.state === 'primitive') {
      if (/[\s,}]/.test(char)) {
        if (this.notesEnabled && ARCHIVE_KEYS.has(this.key)) {
          if (this.primitive === 'true' || this.primitive === 'false') {
            this.archived = this.primitive === 'true';
          }
        }
        this.state = 'afterValue';
        this.consume(char);
      } else this.primitive += char;
      return;
    }
    if (/\s/.test(char)) return;
    switch (this.state) {
      case 'init':
        this.state = char === '{' ? 'key' : 'error';
        break;
      case 'key':
        if (char === '}') this.state = 'completed';
        else if (char === '"') this.startString('key');
        else this.state = 'error';
        break;
      case 'colon':
        this.state = char === ':' ? 'value' : 'error';
        break;
      case 'value': {
        const field =
          this.notesEnabled && THOUGHT_KEYS.has(this.key)
            ? 'thought'
            : this.notesEnabled && ARCHIVE_KEYS.has(this.key)
              ? 'archive'
              : this.key === this.contentKey
                ? 'content'
                : null;
        if (field && this.seenFields.has(field)) {
          this.state = 'error';
          break;
        }
        if (field) this.seenFields.add(field);
        if (char === '"') {
          if (field === 'content' && this.archived === null) {
            this.archived = false;
          }
          if (field === 'content' && !this.seenFields.has('thought')) {
            this.headerComplete = true;
          }
          this.startString(field ?? 'ignored');
        } else if (char === '{' || char === '[') {
          this.skipDepth = 1;
          this.state = 'skip';
        } else {
          this.primitive = char;
          this.state = 'primitive';
        }
        break;
      }
      case 'afterValue':
        this.state = char === ',' ? 'key' : char === '}' ? 'completed' : 'error';
        break;
      case 'completed':
        this.state = 'error';
        break;
    }
  }

  startString(kind) {
    this.state = 'string';
    this.stringKind = kind;
    this.stringValue = '';
    this.highSurrogate = '';
  }

  consumeString(char) {
    if (this.unicode !== null) {
      if (!/^[\da-f]$/i.test(char)) {
        this.state = 'error';
        return;
      }
      this.unicode += char;
      if (this.unicode.length === 4) {
        this.acceptDecoded(String.fromCharCode(parseInt(this.unicode, 16)));
        this.unicode = null;
      }
      return;
    }
    if (this.escape) {
      this.escape = false;
      if (char === 'u') this.unicode = '';
      else if (Object.hasOwn(SIMPLE_ESCAPES, char)) this.acceptDecoded(SIMPLE_ESCAPES[char]);
      else this.state = 'error';
      return;
    }
    if (char === '\\') this.escape = true;
    else if (char === '"') {
      if (this.highSurrogate) this.appendDecoded(this.highSurrogate);
      this.highSurrogate = '';
      if (this.stringKind === 'key') {
        this.key = this.stringValue;
        this.state = 'colon';
      } else {
        if (this.stringKind === 'thought') this.thoughtComplete = true;
        this.state = 'afterValue';
      }
    } else if (char.charCodeAt(0) < 0x20) this.state = 'error';
    else this.acceptDecoded(char);
  }

  acceptDecoded(text) {
    const code = text.charCodeAt(0);
    if (this.highSurrogate) {
      if (text.length === 1 && code >= 0xdc00 && code <= 0xdfff) {
        this.appendDecoded(this.highSurrogate + text);
        this.highSurrogate = '';
        return;
      }
      this.appendDecoded(this.highSurrogate);
      this.highSurrogate = '';
    }
    if (text.length === 1 && code >= 0xd800 && code <= 0xdbff) this.highSurrogate = text;
    else this.appendDecoded(text);
  }

  appendDecoded(text) {
    if (this.stringKind === 'key') this.stringValue += text;
    else if (this.stringKind === 'thought') this.thought += text;
    else if (this.stringKind === 'content') this.content += text;
  }

  drain() {
    let out = '';
    const atEnd = this.finished || this.state === 'completed';
    if (this.archived === null) {
      if (!atEnd) return '';
      this.archived = false;
    }
    if (!this.headerComplete) {
      if (!this.thoughtComplete && !atEnd) return '';
      const rendered = renderScratchpadNote(this.thoughtComplete ? this.thought : '', {
        stage: 'final',
        archived: this.archived,
        companionName: this.companionName,
        drawerPath: this.drawerPath,
        throwOnArchiveError: true,
      });
      if (rendered.archived) {
        this.onArchivedNote?.({ archiveId: rendered.archiveId, thought: this.thought.trim().replace(/\r\n?/g, '\n') });
      }
      out += rendered.text;
      this.headerEmitted = Boolean(rendered.text);
      this.headerComplete = true;
    }
    out += this.content.slice(this.contentCursor);
    this.contentCursor = this.content.length;
    return this.markOutput(out);
  }

  markOutput(text) {
    if (text) this.emittedAny = true;
    return text;
  }

  finish(rawArgs) {
    if (this.finished) return '';
    const args = transportArgs(rawArgs);
    if (args) {
      const thought = this.notesEnabled ? thoughtValue(args) : '';
      const content = typeof args[this.contentKey] === 'string' ? args[this.contentKey] : this.content;
      const archived = this.notesEnabled ? archiveValue(args) : false;
      if (
        thought.startsWith(this.thought) &&
        content.startsWith(this.content) &&
        (!this.headerComplete || thought === this.thought) &&
        (this.archived === null || archived === this.archived)
      ) {
        this.highSurrogate = '';
        this.thought = thought;
        this.content = content;
        this.archived = archived;
        this.thoughtComplete = true;
        this.state = 'completed';
      }
    }
    if (this.highSurrogate) {
      this.appendDecoded(this.highSurrogate);
      this.highSurrogate = '';
    }
    this.finished = true;
    if (this.archived === null && this.state !== 'completed') {
      this.headerComplete = true;
      this.archived = false;
    }
    return this.drain();
  }
}
