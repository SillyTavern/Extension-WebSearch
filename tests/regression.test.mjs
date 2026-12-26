import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
function fixture() {
    const config = { enabled: true, source: 'tavily', budget: 10, cacheLifetime: 60, visit_enabled: true, insertionTemplate: '{{text}}' };
    const cache = new Map();
    const prompts = [];
    const context = { chatId: 'a', chat: [{ is_system: true }, { is_user: true, mes: 'query', extra: {} }] };
    const state = {
        context, prompts, config, calls: 0, extension_settings: { websearch: config },
        storage: { getItem: k => cache.get(k), setItem: (k,v) => cache.set(k,v), clear: () => cache.clear() },
        registerDebugFunction: (_id, _name, _description, action) => { state.clearViaDebugCommand = action; },
        toastr: { success() {} },
        getStringHash: String, onlyUnique: (v,i,a) => a.indexOf(v) === i,
        WEBSEARCH_SOURCES: { TAVILY: 'tavily', SERPER: 'serper' },
        getContext: () => context, isSearchAvailable: () => true, isBreakCondition: () => false,
        extractSearchQuery: s => s, extensionPromptMarker: 'search',
        setExtensionPrompt: (_,s) => prompts.push(s), substituteParamsExtended: (_,v) => v.text,
        supportsMediaArrays: true, VISIT_TARGETS: { NONE: 2, DATA_BANK: 1 },
        visitLinks: () => 'body', uploadFileAttachment: () => 'url', window: { btoa },
        $: () => ({ length: 0 }), appendFileContent: (_,s) => s,
        console: { debug() {}, log() {}, warn() {}, error: (...args) => assert.fail(String(args)) },
    };
    state.doTavilyQuery = state.doSerperQuery = () => {
        state.calls++;
        return { textBits: ['abc😀def'], links: ['link'], images: [] };
    };
    const cacheStateStart = source.indexOf('let cacheRevision = ');
    assert.notEqual(cacheStateStart, -1);
    vm.runInNewContext(source.slice(cacheStateStart, source.indexOf('const extensionPromptMarker', cacheStateStart)), state);
    for (const name of ['performSearchRequest', 'onWebSearchPrompt', 'visitLinksAndAttachToMessage']) {
        const start = source.indexOf('async function ' + name + '(');
        assert.notEqual(start, -1);
        vm.runInNewContext(source.slice(start, source.indexOf('\n}', start) + 2), state);
    }
    const clearStart = source.indexOf("registerDebugFunction('clearWebSearchCache'");
    assert.notEqual(clearStart, -1);
    vm.runInNewContext(source.slice(clearStart, source.indexOf('\n    });', clearStart) + 7), state);
    state.run = () => state.onWebSearchPrompt([{ ...context.chat[1], index: 0 }]);
    return state;
}

test('cache varies by source, budget and images; never cuts surrogate pairs', async () => {
    const f = fixture();
    const search = () => f.performSearchRequest('q');
    await search(); await search();
    assert.equal(f.calls, 1);
    f.config.source = 'serper'; await search();
    f.config.include_images = true; await search();
    f.config.budget = 4;
    assert.equal((await search()).text, 'abc');
    assert.equal(f.calls, 4);
});

test('a search started before clearing cannot replace a fresh result', async () => {
    const f = fixture();
    const started = Promise.withResolvers();
    const deferred = Promise.withResolvers();
    f.doTavilyQuery = () => {
        started.resolve();
        return deferred.promise;
    };
    const oldSearch = f.performSearchRequest('q');
    await started.promise;
    await f.clearViaDebugCommand();
    f.doTavilyQuery = () => ({ textBits: ['fresh'], links: [], images: [] });
    const fresh = await f.performSearchRequest('q');
    deferred.resolve({ textBits: ['stale'], links: [], images: [] });
    assert.equal((await oldSearch).text, 'stale\n');
    assert.equal(fresh.text, 'fresh\n');
    assert.equal((await f.performSearchRequest('q')).text, 'fresh\n');
});

test('clearing waits for an already started cache write', async () => {
    const f = fixture();
    const started = Promise.withResolvers();
    const deferred = Promise.withResolvers();
    const write = f.storage.setItem;
    f.storage.setItem = async (key, value) => {
        started.resolve();
        await deferred.promise;
        write(key, value);
    };
    const oldSearch = f.performSearchRequest('q');
    await started.promise;
    const clear = f.clearViaDebugCommand();
    await new Promise(resolve => setImmediate(resolve));
    deferred.resolve();
    await Promise.all([oldSearch, clear]);
    await f.performSearchRequest('q');
    assert.equal(f.calls, 2);
});

test('a search started during a pending clear waits for the clear', async () => {
    const f = fixture();
    await f.performSearchRequest('q');
    const started = Promise.withResolvers();
    const deferred = Promise.withResolvers();
    const clearStorage = f.storage.clear;
    f.storage.clear = async () => {
        started.resolve();
        await deferred.promise;
        clearStorage();
    };
    const clear = f.clearViaDebugCommand();
    await started.promise;
    const search = f.performSearchRequest('q');
    await new Promise(resolve => setImmediate(resolve));
    deferred.resolve();
    await clear;
    await search;
    assert.equal(f.calls, 2);
});

test('a failed cache clear does not prevent later cache operations', async () => {
    const f = fixture();
    const clearStorage = f.storage.clear;
    f.storage.clear = () => { throw new Error('offline'); };
    await assert.rejects(f.clearViaDebugCommand(), /offline/);
    await f.performSearchRequest('q');
    await f.performSearchRequest('q');
    assert.equal(f.calls, 1);
    f.storage.clear = clearStorage;
    await f.clearViaDebugCommand();
    await f.performSearchRequest('q');
    assert.equal(f.calls, 2);
});

test('cache outage and bypass', async () => {
    const f = fixture();
    let accesses = 0;
    f.storage.getItem = f.storage.setItem = () => { accesses++; throw Error('offline'); };
    assert.ok((await f.performSearchRequest('q')).text);
    await f.performSearchRequest('q', { useCache: false });
    f.config.cacheLifetime = 0;
    await f.performSearchRequest('q');
    assert.equal(accesses, 2);
});

test('filtered system message does not shift attachments', async () => {
    const f = fixture();
    await f.run();
    assert.equal(f.context.chat[0].extra, undefined);
    assert.equal(f.context.chat[1].extra.files.length, 1);
    assert.ok(f.prompts.at(-1));
});

for (const stage of ['doTavilyQuery', 'visitLinks', 'uploadFileAttachment']) {
    test('switch chats during ' + stage, async () => {
        const f = fixture();
        const previous = f.context.chat;
        const original = f[stage];
        f[stage] = async () => {
            f.context.chatId = 'b';
            f.context.chat = structuredClone(previous);
            return original();
        };
        await f.run();
        assert.deepEqual(f.prompts, ['']);
        for (const chat of [previous, f.context.chat]) assert.deepEqual(chat[1].extra, {});
    });
}

test('replacement at the same index invalidates pending results', async () => {
    const f = fixture();
    const search = f.doTavilyQuery;
    f.doTavilyQuery = () => { f.context.chat[1] = structuredClone(f.context.chat[1]); return search(); };
    await f.run();
    assert.deepEqual(f.prompts, ['']);
});
