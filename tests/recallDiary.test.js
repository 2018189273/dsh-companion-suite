import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createDiaryProvider, DIARY_LIMITS } from '../lib/recall/recallDiary.js';

const SCOPE = 'synthetic-home:test-persona';
const hash = value => createHash('sha256').update(value).digest('hex');

async function fixture(t) {
    // Never discover or access a real diary. All fixture contents are generated here.
    const base = await fs.realpath(os.tmpdir());
    const directory = await fs.mkdtemp(path.join(base, 'recall-diary-test-'));
    t.after(async () => {
        // Verify the exact cleanup target remains inside the dedicated temporary namespace.
        assert.equal(path.dirname(directory), base);
        assert.ok(path.basename(directory).startsWith('recall-diary-test-'));
        assert.equal(path.resolve(directory), directory);
        await fs.rm(directory, { recursive: true, force: true });
    });
    return {
        directory,
        file: name => path.join(directory, name),
        write: (name, contents) => fs.writeFile(path.join(directory, name), contents),
        provider: options => createDiaryProvider({ directory, scope: SCOPE, ...options }),
    };
}

function observedFs() {
    const calls = { opens: [], reads: 0, bytes: 0, closes: 0, lstat: 0, realpath: 0, directories: 0 };
    const impl = {
        ...fs,
        async lstat(...args) { calls.lstat++; return fs.lstat(...args); },
        async realpath(...args) { calls.realpath++; return fs.realpath(...args); },
        async opendir(...args) { calls.directories++; return fs.opendir(...args); },
        async open(...args) {
            calls.opens.push(args[0]);
            const handle = await fs.open(...args);
            return {
                stat: (...values) => handle.stat(...values),
                async read(...values) {
                    calls.reads++;
                    const result = await handle.read(...values);
                    calls.bytes += result.bytesRead;
                    return result;
                },
                async close() { calls.closes++; return handle.close(); },
            };
        },
    };
    return { calls, impl };
}

function clock(t) {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    return () => { now += DIARY_LIMITS.cacheMs; };
}

async function linkOrSkip(t, target, link, type) {
    try {
        await fs.symlink(target, link, type);
        return true;
    } catch (error) {
        if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'UNKNOWN'].includes(error.code)) {
            t.skip('Synthetic symlink creation is unavailable in this environment');
            return false;
        }
        throw error;
    }
}

test('configuration fails closed, performs no I/O without an absolute local root and explicit scope', async t => {
    const f = await fixture(t);
    const spy = observedFs();
    for (const options of [
        {}, { scope: SCOPE }, { directory: f.directory }, { directory: 'relative', scope: SCOPE },
        { directory: '', scope: SCOPE }, { directory: f.directory, scope: '' },
        { directory: f.directory, scope: '  ' }, { directory: f.directory, scope: null },
        { directory: f.directory, scope: {} }, { directory: f.directory, scope: false },
        { directory: '\\\\synthetic-host\\share', scope: SCOPE },
    ]) {
        const provider = createDiaryProvider({ ...options, fsImpl: spy.impl });
        assert.deepEqual(await provider.load(), []);
        provider.invalidate();
        assert.deepEqual(await provider.load(), []);
    }
    assert.equal(spy.calls.lstat, 0);
    assert.equal(spy.calls.directories, 0);
    assert.equal(spy.calls.opens.length, 0);
});

test('construction is lazy and missing, empty, and single-file roots return no cards', async t => {
    const f = await fixture(t);
    const spy = observedFs();
    const provider = f.provider({ fsImpl: spy.impl });
    assert.deepEqual(spy.calls.opens, []);
    assert.equal(spy.calls.lstat, 0);
    assert.deepEqual(await provider.load(), []);
    await f.write('2026-01-01.md', 'ONLY_CURRENT_PERSONA');
    provider.invalidate();
    assert.deepEqual(await provider.load(), []);
    assert.deepEqual(spy.calls.opens, []);
    const missing = createDiaryProvider({ directory: f.file('does-not-exist'), scope: SCOPE });
    assert.deepEqual(await missing.load(), []);
    const notDirectory = createDiaryProvider({ directory: f.file('2026-01-01.md'), scope: SCOPE });
    assert.deepEqual(await notDirectory.load(), []);
});

test('loads only sorted historical immediate diaries; newest is excluded regardless of mtime', async t => {
    const f = await fixture(t);
    await f.write('2025-03-05.md', 'SECOND');
    await f.write('2025-03-06.md', 'CURRENT_PERSONA_DO_NOT_READ');
    await f.write('2025-03-04.md', 'FIRST');
    await fs.utimes(f.file('2025-03-06.md'), new Date(0), new Date(0));
    await fs.mkdir(f.file('nested'));
    await fs.writeFile(f.file('nested/2025-03-03.md'), 'NESTED_NOT_READ');
    await fs.mkdir(f.file('2025-03-07.md'));
    const spy = observedFs();
    const cards = await f.provider({ fsImpl: spy.impl }).load();
    assert.deepEqual(cards.map(card => card.date), ['2025-03-04', '2025-03-05']);
    assert.deepEqual(cards.map(card => card.text), ['FIRST', 'SECOND']);
    assert.deepEqual(spy.calls.opens.map(value => path.basename(value)), ['2025-03-04.md', '2025-03-05.md']);
    for (const card of cards) {
        assert.deepEqual(Object.keys(card).sort(), ['date', 'id', 'scope', 'text', 'version']);
        assert.equal(card.scope, SCOPE);
        assert.ok(!card.text.includes(f.directory));
        assert.ok(!card.text.includes('.md'));
        assert.match(card.id, /^diary:[a-f0-9]{64}$/);
        const { version, ...body } = card;
        assert.equal(version, hash(JSON.stringify(body)));
    }
});

test('splits heading levels and preamble, ignores fenced-code headings, retains late sections', async t => {
    const f = await fixture(t);
    const text = 'PREAMBLE\n# First\nONE\n## Second\nTWO\n```md\n# NOT_A_SECTION\n```\n' +
        '### Third ###\nTHREE\n~~~~\n## ALSO_CODE\n~~~~\n###### Last\nLATE_RELEVANT_TEXT';
    await f.write('2025-01-01.md', text);
    await f.write('2025-01-02.md', 'CURRENT');
    const cards = await f.provider().load();
    assert.equal(cards.length, 5);
    assert.equal(cards.map(card => card.text).join(''), text);
    assert.ok(cards.at(-1).text.includes('LATE_RELEVANT_TEXT'));
    assert.ok(cards[2].text.includes('# NOT_A_SECTION'));
    assert.ok(cards[3].text.includes('## ALSO_CODE'));
});

test('chunks entire large sections deterministically with UTF-8 bounds, including late content', async t => {
    const f = await fixture(t);
    const text = '# Unicode\r\n' + '中文🌱𐐀é'.repeat(5_000) + '\nLATE_UNIQUE_REFERENCE';
    await f.write('2025-01-01.md', text);
    await f.write('2025-01-02.md', 'CURRENT');
    const cards = await f.provider().load();
    assert.ok(cards.length > 5);
    assert.equal(cards.map(card => card.text).join(''), text);
    assert.ok(cards.at(-1).text.includes('LATE_UNIQUE_REFERENCE'));
    for (const card of cards) {
        assert.ok(Buffer.byteLength(card.text, 'utf8') <= DIARY_LIMITS.cardBytes);
        assert.ok(!card.text.includes('\ufffd'));
        assert.equal(Buffer.from(card.text).toString('utf8'), card.text);
    }
    assert.deepEqual(await f.provider().load(), cards);
    assert.equal(new Set(cards.map(card => card.id)).size, cards.length);
});

test('very long heading titles also respect the byte bound without dropping their tail', async t => {
    const f = await fixture(t);
    const text = '# ' + '🌻'.repeat(4_000) + '\nHEADING_TAIL';
    await f.write('2025-01-01.md', text);
    await f.write('2025-01-02.md', 'CURRENT');
    const cards = await f.provider().load();
    assert.equal(cards.length, 2);
    assert.equal(cards.map(card => card.text).join(''), text);
    assert.ok(cards.every(card => Buffer.byteLength(card.text) <= DIARY_LIMITS.cardBytes));
});

test('IDs survive unrelated earlier headings; body edits change versions, not section IDs', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', '# Alpha\nOLD_A\n## Beta\nOLD_B\n');
    await f.write('2025-01-02.md', 'CURRENT');
    const provider = f.provider();
    const first = await provider.load();
    await f.write('2025-01-01.md', '# Earlier\nNEW_SECTION\n# Alpha\nOLD_A\n## Beta\nNEW_B\n');
    provider.invalidate();
    const second = await provider.load();
    assert.equal(second[1].id, first[0].id);
    assert.equal(second[1].version, first[0].version);
    assert.equal(second[2].id, first[1].id);
    assert.notEqual(second[2].version, first[1].version);
    assert.notEqual(second[0].id, first[0].id);
});

test('duplicate headings, preamble, and separate source dates have distinct stable identities', async t => {
    const f = await fixture(t);
    const text = 'INTRO\n# Topic\nSAME\n# Topic\nSAME\n## Topic\nSAME\n';
    await f.write('2025-01-01.md', text);
    await f.write('2025-01-02.md', text);
    await f.write('2025-01-03.md', 'CURRENT');
    const provider = f.provider();
    const first = await provider.load();
    assert.equal(first.length, 8);
    assert.equal(new Set(first.map(card => card.id)).size, 8);
    provider.invalidate();
    assert.deepEqual(await provider.load(), first);
    const otherScope = await f.provider({ scope: 'synthetic-home:other' }).load();
    assert.equal(otherScope[0].id, first[0].id);
    assert.notEqual(otherScope[0].version, first[0].version);
});

test('30-second cache coalesces loads, protects cached cards, and reuses unchanged fingerprints', async t => {
    const tick = clock(t);
    const f = await fixture(t);
    await f.write('2025-01-01.md', '# Topic\nFIRST');
    await f.write('2025-01-02.md', 'CURRENT');
    const spy = observedFs();
    const provider = f.provider({ fsImpl: spy.impl });
    const [first, duplicate] = await Promise.all([provider.load(), provider.load()]);
    assert.deepEqual(first, duplicate);
    assert.equal(spy.calls.opens.length, 1);
    const stats = { ...spy.calls, opens: spy.calls.opens.slice() };
    first[0].text = 'CALLER_MUTATION';
    first.length = 0;
    assert.deepEqual(await provider.load(), duplicate);
    assert.deepEqual(spy.calls, stats);
    tick();
    assert.deepEqual(await provider.load(), duplicate);
    assert.equal(spy.calls.opens.length, 1);
    assert.equal(spy.calls.directories, 2);
    await f.write('2025-01-01.md', '# Topic\nCHANGED');
    assert.deepEqual(await provider.load(), duplicate); // Deliberately throttled until the next check.
    tick();
    const changed = await provider.load();
    assert.equal(changed[0].text, '# Topic\nCHANGED');
    assert.equal(changed[0].id, duplicate[0].id);
    assert.notEqual(changed[0].version, duplicate[0].version);
    assert.equal(spy.calls.opens.length, 2);
});

test('metadata refresh handles new latest, deleted sources, and only reads newly historical files', async t => {
    const tick = clock(t);
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'OLD');
    await f.write('2025-01-02.md', 'FORMER_CURRENT');
    const spy = observedFs();
    const provider = f.provider({ fsImpl: spy.impl });
    await provider.load();
    await f.write('2025-01-03.md', 'NEW_CURRENT');
    tick();
    assert.deepEqual((await provider.load()).map(card => card.text), ['OLD', 'FORMER_CURRENT']);
    assert.deepEqual(spy.calls.opens.map(value => path.basename(value)), ['2025-01-01.md', '2025-01-02.md']);
    await fs.unlink(f.file('2025-01-01.md'));
    tick();
    assert.deepEqual((await provider.load()).map(card => card.text), ['FORMER_CURRENT']);
    await fs.unlink(f.file('2025-01-03.md'));
    tick();
    assert.deepEqual(await provider.load(), []);
});

test('invalidate forces content reads even when a filesystem reports identical fingerprints', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'BEFORE');
    await f.write('2025-01-02.md', 'LATEST');
    const target = f.file('2025-01-01.md');
    const frozen = await fs.lstat(target, { bigint: true });
    const spy = observedFs();
    const impl = {
        ...spy.impl,
        lstat: (value, ...rest) => value === target ? Promise.resolve(frozen) : spy.impl.lstat(value, ...rest),
        async open(value, ...rest) {
            const handle = await spy.impl.open(value, ...rest);
            return value === target ? { ...handle, stat: async () => frozen } : handle;
        },
    };
    const provider = f.provider({ fsImpl: impl });
    assert.equal((await provider.load())[0].text, 'BEFORE');
    await f.write('2025-01-01.md', 'AFTER!');
    provider.invalidate();
    assert.equal((await provider.load())[0].text, 'AFTER!');
    assert.equal(spy.calls.opens.length, 2);
});

test('invalidation during a load cannot publish stale results; subsequent work is serialized', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'BEFORE');
    await f.write('2025-01-02.md', 'LATEST');
    let entered, release;
    const started = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    t.after(() => release());
    const spy = observedFs();
    let block = true;
    const provider = f.provider({ fsImpl: {
        ...spy.impl,
        async open(...args) {
            if (block) { block = false; entered(); await gate; }
            return spy.impl.open(...args);
        },
    } });
    const oldLoad = provider.load();
    await started;
    provider.invalidate();
    await f.write('2025-01-01.md', 'AFTER!');
    const newLoad = provider.load();
    assert.equal(spy.calls.opens.length, 0);
    release();
    assert.deepEqual(await oldLoad, []);
    assert.equal((await newLoad)[0].text, 'AFTER!');
    assert.equal(spy.calls.opens.length, 2);
    assert.equal(spy.calls.closes, 2);
});

test('missing or inaccessible source after invalidation never returns cached contents or raw errors', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'OLD_SYNTHETIC');
    await f.write('2025-01-02.md', 'LATEST');
    let denied = false;
    const provider = f.provider({ fsImpl: {
        ...fs,
        async open(...args) {
            if (denied) throw new Error('MUST_NOT_LEAK_SYNTHETIC_FILESYSTEM_DETAILS');
            return fs.open(...args);
        },
    } });
    assert.equal((await provider.load()).length, 1);
    denied = true;
    provider.invalidate();
    assert.deepEqual(await provider.load(), []);
    await fs.unlink(f.file('2025-01-01.md'));
    provider.invalidate();
    assert.deepEqual(await provider.load(), []);
});

test('rejects malformed dates, non-md files, invalid UTF-8, NUL text, and oversized files', async t => {
    const f = await fixture(t);
    for (const name of ['notes.md', 'chat.jsonl', 'keys.json', '2025-1-01.md', '2025-01-05.MD',
        '2025-02-29.md', '2025-04-31.md', '2025-00-01.md', '2025-13-01.md', '0000-01-01.md', '2025-01-00.md']) {
        await f.write(name, 'INVALID_NOT_READ');
    }
    await f.write('2024-02-29.md', 'VALID_LEAP_DAY');
    await f.write('2025-01-01.md', Buffer.from([0xc3, 0x28]));
    await f.write('2025-01-02.md', 'BINARY\0TEXT');
    await f.write('2025-01-03.md', Buffer.alloc(DIARY_LIMITS.fileBytes + 1, 0x61));
    await f.write('2025-01-04.md', 'CURRENT');
    const spy = observedFs();
    assert.deepEqual((await f.provider({ fsImpl: spy.impl }).load()).map(card => card.text), ['VALID_LEAP_DAY']);
    assert.deepEqual(spy.calls.opens.map(value => path.basename(value)),
        ['2024-02-29.md', '2025-01-01.md', '2025-01-02.md']);
});

test('oversized newest file is excluded without mistakenly excluding the prior regular diary', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'HISTORICAL');
    await f.write('2025-01-02.md', Buffer.alloc(DIARY_LIMITS.fileBytes + 1, 0x61));
    const spy = observedFs();
    assert.deepEqual((await f.provider({ fsImpl: spy.impl }).load()).map(card => card.text), ['HISTORICAL']);
    assert.equal(spy.calls.opens.length, 1);
});

test('rejects path escapes, trailing-newline filenames, and noncanonical file realpaths before opening', async t => {
    const f = await fixture(t);
    const outside = await fixture(t);
    await f.write('2025-01-01.md', 'ESCAPED_NOT_READ');
    await f.write('2025-01-02.md', 'ALLOWED');
    await f.write('2025-01-03.md', 'CURRENT');
    const spy = observedFs();
    const evilNames = ['../2025-01-01.md', '2025-01-01.md\n', '/2025-01-01.md', '..\\2025-01-01.md'];
    const impl = {
        ...spy.impl,
        async opendir(...args) {
            const directory = await spy.impl.opendir(...args);
            return (async function* () {
                yield* directory;
                for (const name of evilNames) yield { name, isFile: () => true, isSymbolicLink: () => false };
            })();
        },
        realpath: (value, ...rest) => value === f.file('2025-01-01.md')
            ? Promise.resolve(outside.file('2025-01-01.md')) : spy.impl.realpath(value, ...rest),
    };
    assert.deepEqual((await f.provider({ fsImpl: impl }).load()).map(card => card.text), ['ALLOWED']);
    assert.deepEqual(spy.calls.opens, [f.file('2025-01-02.md')]);
});

test('requires realpath to equal the selected root, not merely share its prefix', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'NOT_READ');
    await f.write('2025-01-02.md', 'CURRENT');
    const spy = observedFs();
    const provider = f.provider({ fsImpl: {
        ...spy.impl,
        realpath: (value, ...rest) => value === f.directory
            ? Promise.resolve(`${f.directory}-elsewhere`) : spy.impl.realpath(value, ...rest),
    } });
    assert.deepEqual(await provider.load(), []);
    assert.deepEqual(spy.calls.opens, []);
    assert.equal(spy.calls.directories, 0);
});

test('Windows root equality tolerates case differences without widening containment', { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'CASE_INSENSITIVE_ROOT');
    await f.write('2025-01-02.md', 'CURRENT');
    const cards = await f.provider({ directory: f.directory.toUpperCase() + path.sep }).load();
    assert.deepEqual(cards.map(card => card.text), ['CASE_INSENSITIVE_ROOT']);
});

test('symlink file entries are ignored and their target contents are never opened', async t => {
    const f = await fixture(t);
    const outside = await fixture(t);
    await outside.write('target.txt', 'OUTSIDE_NOT_READ');
    if (!await linkOrSkip(t, outside.file('target.txt'), f.file('2025-01-01.md'), 'file')) return;
    await f.write('2025-01-02.md', 'ALLOWED');
    await f.write('2025-01-03.md', 'CURRENT');
    const spy = observedFs();
    assert.deepEqual((await f.provider({ fsImpl: spy.impl }).load()).map(card => card.text), ['ALLOWED']);
    assert.deepEqual(spy.calls.opens, [f.file('2025-01-02.md')]);
});

test('directory symlinks/junctions are rejected both as the selected root and as an ancestor', async t => {
    const f = await fixture(t);
    const outside = await fixture(t);
    await fs.mkdir(outside.file('child'));
    await fs.writeFile(outside.file('child/2025-01-01.md'), 'OUTSIDE_NOT_READ');
    await fs.writeFile(outside.file('child/2025-01-02.md'), 'OUTSIDE_CURRENT');
    await outside.write('2025-01-01.md', 'OUTSIDE_NOT_READ');
    await outside.write('2025-01-02.md', 'OUTSIDE_CURRENT');
    const link = f.file('linked');
    if (!await linkOrSkip(t, outside.directory, link, process.platform === 'win32' ? 'junction' : 'dir')) return;
    const spy = observedFs();
    for (const directory of [link, path.join(link, 'child')]) {
        assert.deepEqual(await createDiaryProvider({ directory, scope: SCOPE, fsImpl: spy.impl }).load(), []);
    }
    assert.deepEqual(spy.calls.opens, []);
    assert.equal(spy.calls.directories, 0);
});

test('symlink swap between metadata and open is rejected before any content read', async t => {
    const f = await fixture(t);
    const outside = await fixture(t);
    await outside.write('target.txt', 'OUTSIDE_NOT_READ');
    const probe = f.file('probe');
    if (!await linkOrSkip(t, outside.file('target.txt'), probe, 'file')) return;
    await fs.unlink(probe);
    await f.write('2025-01-01.md', 'ORIGINAL');
    await f.write('2025-01-02.md', 'CURRENT');
    const spy = observedFs();
    const provider = f.provider({ fsImpl: {
        ...spy.impl,
        async open(value, ...rest) {
            await fs.unlink(value);
            await fs.symlink(outside.file('target.txt'), value, 'file');
            return spy.impl.open(value, ...rest);
        },
    } });
    assert.deepEqual(await provider.load(), []);
    assert.equal(spy.calls.reads, 0);
});

test('file changes during a bounded read discard the partial or changed card and close the handle', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'ORIGINAL');
    await f.write('2025-01-02.md', 'CURRENT');
    const spy = observedFs();
    const provider = f.provider({ fsImpl: {
        ...spy.impl,
        async open(value, ...rest) {
            const handle = await spy.impl.open(value, ...rest);
            return {
                ...handle,
                async read(...args) {
                    const result = await handle.read(...args);
                    await fs.appendFile(value, 'GROWTH');
                    return result;
                },
            };
        },
    } });
    assert.deepEqual(await provider.load(), []);
    assert.equal(spy.calls.bytes, Buffer.byteLength('ORIGINAL'));
    assert.equal(spy.calls.closes, 1);
});

test('128-entry cap fails closed on overflow before reading any file', async t => {
    const f = await fixture(t);
    const base = Date.UTC(2020, 0, 1);
    for (let i = 0; i < DIARY_LIMITS.directoryEntries; i++) {
        const date = new Date(base + i * 86_400_000).toISOString().slice(0, 10);
        await f.write(`${date}.md`, `SYNTHETIC_${i}`);
    }
    const spy = observedFs();
    const provider = f.provider({ fsImpl: spy.impl });
    assert.equal((await provider.load()).length, 127);
    assert.equal(spy.calls.opens.length, 127);
    await f.write('not-a-diary.txt', 'OVERFLOW');
    provider.invalidate();
    assert.deepEqual(await provider.load(), []);
    assert.equal(spy.calls.opens.length, 127);
});

test('512-card budget is deterministic and never reads later files after reaching the cap', async t => {
    const f = await fixture(t);
    const text = Array.from({ length: 600 }, (_, i) => `# Section ${i}\nCONTENT_${i}\n`).join('');
    await f.write('2025-01-01.md', text);
    await f.write('2025-01-02.md', 'BEYOND_CARD_BUDGET');
    await f.write('2025-01-03.md', 'CURRENT');
    const spy = observedFs();
    const provider = f.provider({ fsImpl: spy.impl });
    const cards = await provider.load();
    assert.equal(cards.length, DIARY_LIMITS.cards);
    assert.ok(cards.at(-1).text.includes('CONTENT_511'));
    assert.equal(spy.calls.opens.length, 1);
    provider.invalidate();
    assert.deepEqual(await provider.load(), cards);
});

test('16-MiB total-read budget is enforced even for files whose whitespace yields few cards', async t => {
    const f = await fixture(t);
    const contents = Buffer.alloc(DIARY_LIMITS.fileBytes, 0x20);
    Buffer.from('LATE_TEXT').copy(contents, contents.length - 9);
    for (let i = 1; i <= 9; i++) await f.write(`2025-01-0${i}.md`, contents);
    await f.write('2025-01-10.md', 'CURRENT');
    const spy = observedFs();
    const cards = await f.provider({ fsImpl: spy.impl }).load();
    assert.equal(spy.calls.bytes, DIARY_LIMITS.readBytes);
    assert.equal(spy.calls.opens.length, 8);
    assert.equal(cards.length, 8);
    assert.ok(cards.every(card => card.text.endsWith('LATE_TEXT')));
});

test('partial file reads are assembled correctly; failed reads consume budget and close handles', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'SYNTHETIC_PARTIAL_READ');
    await f.write('2025-01-02.md', 'CURRENT');
    const spy = observedFs();
    let fail = false;
    const provider = f.provider({ fsImpl: {
        ...spy.impl,
        async open(...args) {
            const handle = await spy.impl.open(...args);
            return { ...handle, read: (buffer, offset, length, position) => fail
                ? Promise.reject(new Error('SYNTHETIC_READ_FAILURE'))
                : handle.read(buffer, offset, Math.min(length, 3), position) };
        },
    } });
    assert.equal((await provider.load())[0].text, 'SYNTHETIC_PARTIAL_READ');
    assert.ok(spy.calls.reads > 1);
    assert.equal(spy.calls.closes, 1);
    fail = true;
    provider.invalidate();
    assert.deepEqual(await provider.load(), []);
    assert.equal(spy.calls.closes, 2);
});


test('null configuration and filesystem failures fail closed without leaking exceptions', async t => {
    const f = await fixture(t);
    assert.deepEqual(await createDiaryProvider().load(), []);
    assert.deepEqual(await createDiaryProvider(null).load(), []);
    for (const method of ['lstat', 'realpath', 'opendir']) {
        const provider = f.provider({ fsImpl: {
            ...fs,
            [method]: async () => { throw new Error('PRIVATE_SYNTHETIC_ERROR_DETAILS'); },
        } });
        assert.deepEqual(await provider.load(), []);
        provider.invalidate();
        assert.deepEqual(await provider.load(), []);
    }
});

test('late-chunk edits change the full affected card version without modifying earlier chunks', async t => {
    const f = await fixture(t);
    const prefix = '# Same heading\n' + 'x'.repeat(25_000);
    await f.write('2025-01-01.md', prefix + 'OLD_TAIL');
    await f.write('2025-01-02.md', 'CURRENT');
    const provider = f.provider();
    const before = await provider.load();
    await f.write('2025-01-01.md', prefix + 'NEW_TAIL');
    provider.invalidate();
    const after = await provider.load();
    assert.equal(after.length, 3);
    assert.deepEqual(after.slice(0, -1), before.slice(0, -1));
    assert.equal(after.at(-1).id, before.at(-1).id);
    assert.notEqual(after.at(-1).version, before.at(-1).version);
    assert.ok(after.at(-1).text.endsWith('NEW_TAIL'));
});

test('a partially cached file is reread if earlier deletions leave room for its previously excluded tail', async t => {
    const tick = clock(t);
    const f = await fixture(t);
    const many = (prefix, count) => Array.from({ length: count }, (_, i) => `# ${prefix} ${i}\nTEXT_${i}\n`).join('');
    await f.write('2025-01-01.md', many('First', 500));
    await f.write('2025-01-02.md', many('Second', 20));
    await f.write('2025-01-03.md', 'CURRENT');
    const spy = observedFs();
    const provider = f.provider({ fsImpl: spy.impl });
    const first = await provider.load();
    assert.equal(first.length, 512);
    assert.ok(first.at(-1).text.includes('Second 11'));
    tick();
    assert.deepEqual(await provider.load(), first);
    assert.equal(spy.calls.opens.length, 2);
    await fs.unlink(f.file('2025-01-01.md'));
    tick();
    const second = await provider.load();
    assert.equal(second.length, 20);
    assert.ok(second.at(-1).text.includes('Second 19'));
    assert.equal(spy.calls.opens.length, 3);
});

test('a mismatched opened inode is rejected without reading the substituted handle', async t => {
    const f = await fixture(t);
    const outside = await fixture(t);
    await f.write('2025-01-01.md', 'ORIGINAL');
    await f.write('2025-01-02.md', 'CURRENT');
    await outside.write('not-a-diary.txt', 'OUTSIDE!');
    const spy = observedFs();
    const provider = f.provider({ fsImpl: {
        ...spy.impl,
        open: (_value, ...rest) => spy.impl.open(outside.file('not-a-diary.txt'), ...rest),
    } });
    assert.deepEqual(await provider.load(), []);
    assert.equal(spy.calls.reads, 0);
    assert.equal(spy.calls.closes, 1);
});

test('root is rechecked after opening and before reading, not only during the directory scan', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'ORIGINAL');
    await f.write('2025-01-02.md', 'CURRENT');
    const spy = observedFs();
    let changed = false;
    const provider = f.provider({ fsImpl: {
        ...spy.impl,
        async open(...args) {
            const handle = await spy.impl.open(...args);
            changed = true;
            return handle;
        },
        realpath: (value, ...rest) => value === f.directory && changed
            ? Promise.resolve(f.directory + '-different-root') : spy.impl.realpath(value, ...rest),
    } });
    assert.deepEqual(await provider.load(), []);
    assert.equal(spy.calls.reads, 0);
    assert.equal(spy.calls.closes, 1);
});

test('Windows drive-relative and drive-unspecified roots fail closed without filesystem access', { skip: process.platform !== 'win32' }, async () => {
    const spy = observedFs();
    for (const directory of ['C:synthetic-relative', '\\synthetic-rooted', '/synthetic-rooted']) {
        assert.deepEqual(await createDiaryProvider({ directory, scope: SCOPE, fsImpl: spy.impl }).load(), []);
    }
    assert.equal(spy.calls.lstat, 0);
});

test('individual metadata failures and explicitly marked reparse entries are skipped without content reads', async t => {
    const f = await fixture(t);
    await f.write('2025-01-01.md', 'UNREADABLE_METADATA');
    await f.write('2025-01-02.md', 'REPARSE_NOT_READ');
    await f.write('2025-01-03.md', 'ALLOWED');
    await f.write('2025-01-04.md', 'CURRENT');
    const spy = observedFs();
    const provider = f.provider({ fsImpl: {
        ...spy.impl,
        async lstat(value, ...rest) {
            if (value === f.file('2025-01-01.md')) throw new Error('SYNTHETIC_METADATA_FAILURE');
            const stat = await spy.impl.lstat(value, ...rest);
            if (value === f.file('2025-01-02.md')) {
                const reparse = Object.create(stat);
                reparse.isReparsePoint = () => true;
                return reparse;
            }
            return stat;
        },
    } });
    assert.deepEqual((await provider.load()).map(card => card.text), ['ALLOWED']);
    assert.deepEqual(spy.calls.opens, [f.file('2025-01-03.md')]);
});
