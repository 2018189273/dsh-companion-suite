import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const DIARY_LIMITS = Object.freeze({
    cacheMs: 30_000,
    fileBytes: 2 * 1024 * 1024,
    readBytes: 16 * 1024 * 1024,
    directoryEntries: 128,
    cards: 512,
    cardBytes: 10_000,
});

const digest = value => createHash('sha256').update(value).digest('hex');
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;
const samePath = (a, b) => pathKey(path.resolve(a)) === pathKey(path.resolve(b));
const fingerprint = stat => [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size,
    stat.mtimeNs ?? stat.mtimeMs, stat.ctimeNs ?? stat.ctimeMs, stat.birthtimeNs ?? stat.birthtimeMs]
    .map(String).join(':');
const isLink = stat => stat.isSymbolicLink() || stat.isReparsePoint?.() === true;
const copyCards = cards => cards.map(card => ({ ...card }));
const unavailable = () => new Error('Diary unavailable');

function diaryDate(name) {
    if (typeof name !== 'string' || name.length !== 13 || !/^\d{4}-\d{2}-\d{2}\.md$/.test(name)) return null;
    const date = name.slice(0, 10);
    const [year, month, day] = date.split('-').map(Number);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1] ? date : null;
}

function selectedRoot(directory) {
    // UNC/device namespaces are not local diary roots. Never coerce config objects to paths.
    if (typeof directory !== 'string' || !directory || directory.includes('\0') ||
        /^[\\/]{2}/.test(directory) || !path.isAbsolute(directory) ||
        (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(directory))) return null;
    return path.resolve(directory);
}

/** ATX headings outside fenced code; offsets, not whole-file line/section arrays. */
function* sections(text) {
    let start = 0;
    let identity = ['preamble'];
    let fence = null;
    const occurrences = new Map();
    const lines = /[^\n]*(?:\n|$)/g;
    for (const match of text.matchAll(lines)) {
        if (!match[0]) break;
        const line = match[0].replace(/\r?\n$/, '');
        const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
            if (marker && marker[1][0] === fence.char && marker[1].length >= fence.length &&
                !marker[2].trim()) fence = null;
            continue;
        }
        if (marker && (marker[1][0] !== '`' || !marker[2].includes('`'))) {
            fence = { char: marker[1][0], length: marker[1].length };
            continue;
        }
        const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
        if (!heading) continue;
        if (match.index > start) yield { start, end: match.index, identity };
        const title = (heading[2] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim();
        const key = digest(JSON.stringify([heading[1].length, title]));
        const occurrence = (occurrences.get(key) ?? 0) + 1;
        occurrences.set(key, occurrence);
        identity = ['heading', key, occurrence];
        start = match.index;
    }
    if (start < text.length) yield { start, end: text.length, identity };
}

/** Byte-bounded, deterministic chunks without splitting a Unicode code point. */
function* chunks(text, start, end) {
    let chunkStart = start;
    let bytes = 0;
    for (let i = start; i < end;) {
        const code = text.codePointAt(i);
        const width = code > 0xffff ? 2 : 1;
        const size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
        if (bytes + size > DIARY_LIMITS.cardBytes) {
            yield text.slice(chunkStart, i);
            chunkStart = i;
            bytes = 0;
        }
        bytes += size;
        i += width;
    }
    if (chunkStart < end) yield text.slice(chunkStart, end);
}

function* cardsFromText(text, filename, scope) {
    const date = diaryDate(filename);
    for (const section of sections(text)) {
        let chunk = 0;
        for (const content of chunks(text, section.start, section.end)) {
            const identity = [filename, section.identity, chunk++];
            if (!content.trim()) continue;
            // Origin stays private: neither the selected path nor filename is added to model text.
            const id = `diary:${digest(JSON.stringify(identity))}`;
            const body = { id, date, text: content, scope };
            yield { id, version: digest(JSON.stringify(body)), date, text: content, scope };
        }
    }
}

function collectCards(text, filename, scope, capacity) {
    const cards = [];
    for (const card of cardsFromText(text, filename, scope)) {
        if (cards.length === capacity) return { cards, complete: false };
        cards.push(card);
    }
    return { cards, complete: true };
}

/**
 * Lazy, read-only provider. `scope` is an explicit, opaque nonempty string supplied AFTER
 * the caller's home/permission gate; this module cannot determine authorization itself.
 *
 * All errors fail closed without logging paths/content or exposing filesystem exceptions.
 * Invalid individual files are skipped; an unsafe/unreadable root or directory overflow
 * empties the entire snapshot. The 128-entry cap includes non-diary entries, bounding scans
 * as well as reads. Only immediate, regular, real YYYY-MM-DD.md files are candidates.
 *
 * IDs use filename + heading level/title/occurrence + chunk ordinal (a separate preamble
 * identity). Inserting a DIFFERENT earlier heading leaves existing IDs unchanged. Repeated
 * identical headings are distinguished by occurrence, so inserting another identical one
 * can shift those occurrences. Editing/splitting a section keeps positional chunk identity
 * and changes the full-card version; renaming its heading/date establishes a new identity.
 * No source path/filename is attached to the public card. Source markdown is not rewritten.
 *
 * fsImpl implements node:fs/promises (opendir, lstat, realpath, open/FileHandle). Native
 * O_NOFOLLOW is used where available, plus pre/post-open root, realpath and inode checks
 * on all platforms (including Windows junctions and case-insensitive path comparisons).
 */
export function createDiaryProvider(options = {}) {
    const { directory, scope, fsImpl = fs } = options ?? {};
    const root = selectedRoot(directory);
    const configured = root !== null && typeof scope === 'string' && scope.trim().length > 0;
    let epoch = 0;
    let cache = null;
    let flight = null;

    // Checking EVERY component also rejects directory symlinks/junctions in ancestors.
    async function checkRoot(expected) {
        const volume = path.parse(root).root;
        let component = volume;
        let stat = await fsImpl.lstat(component, { bigint: true });
        if (isLink(stat) || !stat.isDirectory()) throw unavailable();
        for (const part of root.slice(volume.length).split(path.sep).filter(Boolean)) {
            component = path.join(component, part);
            stat = await fsImpl.lstat(component, { bigint: true });
            if (isLink(stat) || !stat.isDirectory()) throw unavailable();
        }
        if (!samePath(await fsImpl.realpath(root), root)) throw unavailable();
        const after = await fsImpl.lstat(root, { bigint: true });
        if (isLink(after) || !after.isDirectory() || fingerprint(after) !== fingerprint(stat) ||
            (expected && fingerprint(after) !== expected)) throw unavailable();
        return fingerprint(after);
    }

    function filePath(name) {
        if (!diaryDate(name)) throw unavailable();
        const absolute = path.join(root, name);
        if (!samePath(path.dirname(absolute), root) || path.basename(absolute) !== name) throw unavailable();
        return absolute;
    }

    async function fileMetadata(name) {
        try {
            const absolute = filePath(name);
            const stat = await fsImpl.lstat(absolute, { bigint: true });
            if (isLink(stat) || !stat.isFile() || !samePath(await fsImpl.realpath(absolute), absolute)) return null;
            const size = Number(stat.size);
            if (!Number.isSafeInteger(size) || size < 0) return null;
            return { name, absolute, size, fingerprint: fingerprint(stat) };
        } catch {
            return null;
        }
    }

    async function readCards(record, rootStamp, budget, capacity) {
        await checkRoot(rootStamp);
        const before = await fileMetadata(record.name);
        if (!before || before.fingerprint !== record.fingerprint) return null;
        let handle;
        try {
            // NONBLOCK also prevents a raced FIFO from blocking open on POSIX.
            handle = await fsImpl.open(record.absolute,
                constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
            const opened = await handle.stat({ bigint: true });
            if (!opened.isFile() || isLink(opened) || fingerprint(opened) !== record.fingerprint) return null;
            await checkRoot(rootStamp);
            const current = await fileMetadata(record.name);
            if (!current || current.fingerprint !== record.fingerprint) return null;
            // Reserve before reading, including failed/partial attempts; never read past stat size.
            budget.remaining -= record.size;
            const buffer = Buffer.alloc(record.size);
            let offset = 0;
            while (offset < buffer.length) {
                const result = await handle.read(buffer, offset, buffer.length - offset, offset);
                if (!Number.isInteger(result.bytesRead) || result.bytesRead <= 0 ||
                    result.bytesRead > buffer.length - offset) return null;
                offset += result.bytesRead;
            }
            const after = await handle.stat({ bigint: true });
            if (!after.isFile() || fingerprint(after) !== record.fingerprint) return null;
            await checkRoot(rootStamp);
            const final = await fileMetadata(record.name);
            if (!final || final.fingerprint !== record.fingerprint) return null;
            const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
            if (text.includes('\0')) return null;
            return collectCards(text, record.name, scope, capacity);
        } catch {
            return null;
        } finally {
            if (handle) await handle.close().catch(() => {});
        }
    }

    async function refresh(previous, revision) {
        const rootStamp = await checkRoot();
        const names = [];
        const directoryHandle = await fsImpl.opendir(root, { bufferSize: 32 });
        let entryCount = 0;
        for await (const entry of directoryHandle) {
            if (++entryCount > DIARY_LIMITS.directoryEntries) throw unavailable();
            if (diaryDate(entry.name) && !isLink(entry) && entry.isFile()) names.push(entry.name);
        }
        await checkRoot(rootStamp);
        names.sort();
        const records = [];
        for (const name of names) {
            await checkRoot(rootStamp);
            const record = await fileMetadata(name);
            if (record) records.push(record);
        }
        // A regular but oversized newest diary is still the one already in the persona.
        records.pop();
        const cards = [];
        const files = new Map();
        const budget = { remaining: DIARY_LIMITS.readBytes };
        for (const record of records) {
            if (revision !== epoch) return null;
            const capacity = DIARY_LIMITS.cards - cards.length;
            if (capacity === 0) break;
            if (record.size > DIARY_LIMITS.fileBytes) continue;
            const old = previous?.files.get(record.name);
            let result;
            if (old?.fingerprint === record.fingerprint && (old.complete || old.cards.length >= capacity)) {
                result = { cards: old.cards.slice(0, capacity), complete: old.complete && old.cards.length <= capacity };
            } else if (record.size <= budget.remaining) {
                result = await readCards(record, rootStamp, budget, capacity);
            }
            if (!result) continue;
            files.set(record.name, { ...result, fingerprint: record.fingerprint });
            cards.push(...result.cards);
        }
        await checkRoot(rootStamp);
        return { cards, files, checkedAt: Date.now() };
    }

    function load() {
        if (!configured) return Promise.resolve([]);
        const age = cache ? Date.now() - cache.checkedAt : Infinity;
        if (cache && age >= 0 && age < DIARY_LIMITS.cacheMs) return Promise.resolve(copyCards(cache.cards));
        if (flight) {
            // Serialize invalidated work too: repeated invalidation cannot create unbounded readers.
            return flight.epoch === epoch ? flight.promise.then(copyCards) : flight.promise.then(() => load());
        }
        const operation = { epoch, promise: null };
        const previous = cache;
        flight = operation;
        operation.promise = (async () => {
            try {
                const next = await refresh(previous, operation.epoch);
                if (operation.epoch !== epoch || !next) return [];
                cache = next;
                return next.cards;
            } catch {
                if (operation.epoch === epoch) cache = { cards: [], files: new Map(), checkedAt: Date.now() };
                return [];
            } finally {
                if (flight === operation) flight = null;
            }
        })();
        return operation.promise.then(copyCards);
    }

    function invalidate() {
        epoch++;
        cache = null; // Fingerprints are insufficient after explicit invalidation; force fresh reads.
    }

    return { load, invalidate };
}



