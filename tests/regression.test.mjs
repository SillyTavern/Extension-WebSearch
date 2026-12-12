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
        storage: { getItem: k => cache.get(k), setItem: (k,v) => cache.set(k,v) },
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
    for (const name of ['performSearchRequest', 'onWebSearchPrompt', 'visitLinksAndAttachToMessage']) {
        const start = source.indexOf('async function ' + name + '(');
        assert.notEqual(start, -1);
        vm.runInNewContext(source.slice(start, source.indexOf('\n}', start) + 2), state);
    }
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
