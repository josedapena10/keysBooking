// Run with: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { buildOriginUrl } from '../src/index.js';

const X = 'https://xruq-v9q0-hayo.n7c.xano.io';
const W = 'https://kb-images.example.workers.dev';

// --- Minimal stand-ins for the Workers runtime -------------------------------
function setup(upstream = { status: 200, type: 'image/jpeg', body: 'JPEGDATA' }) {
    const store = new Map();
    const fetched = [];
    const options = [];
    globalThis.caches = {
        default: {
            match: async (req) => {
                const hit = store.get(req.url);
                return hit ? hit.clone() : undefined;
            },
            put: async (req, res) => {
                store.set(req.url, res);
            },
        },
    };
    globalThis.fetch = async (url, init) => {
        fetched.push(String(url));
        options.push(init);
        return new Response(upstream.body, {
            status: upstream.status,
            headers: { 'content-type': upstream.type },
        });
    };
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    const run = async (url, method = 'GET') => {
        const res = await worker.fetch(new Request(url, { method }), {}, ctx);
        await Promise.all(pending);
        return res;
    };
    return { run, fetched, store, upstream, options };
}

// --- URL allow-listing --------------------------------------------------------
test('maps a vault photo to the fixed Xano origin', () => {
    assert.equal(
        buildOriginUrl(`${W}/vault/abc/123/def/photo-preview.jpeg?tpl=large.jpg`),
        `${X}/vault/abc/123/def/photo-preview.jpeg?tpl=large.jpg`,
    );
});

test('allows dots inside a real Xano folder name', () => {
    const path = '/vault/qmQ8aYUK/4hXS55ZIZMwPgd4QKDRj1dshrJ8/_jZehQ../0c2cb23b-734a-474b-8c92-e8026dc16b31.jpg';
    assert.equal(buildOriginUrl(`${W}${path}?tpl=large.jpg`), `${X}${path}?tpl=large.jpg`);
});

test('drops cache-busting and unknown query params', () => {
    assert.equal(
        buildOriginUrl(`${W}/vault/a/b.jpg?tpl=xlarge.jpg&imgRetryTs=123&x=1`),
        `${X}/vault/a/b.jpg?tpl=xlarge.jpg`,
    );
    assert.equal(buildOriginUrl(`${W}/vault/a/b.jpg?imgRetryTs=1`), `${X}/vault/a/b.jpg`);
});

test('refuses anything that is not a vault photo', () => {
    for (const bad of [
        `${W}/api:WurmsjHX/user`, // Xano API
        `${W}/vault/a/b.pdf`, // not a photo
        `${W}/vault/a/b.svg`, // svg can carry scripts
        `${W}/vault/../api:WurmsjHX/user.jpg`, // path traversal
        `${W}/vault/%2e%2e/api:WurmsjHX/user.jpg`, // encoded traversal
        `${W}/vault/a/..%2f..%2fapi.jpg`, // encoded slashes
        `${W}/vault/a/..%5c..%5capi.jpg`, // encoded backslashes
        `${W}/vault/a/%252e%252e%252fapi.jpg`, // double-encoded traversal
        `${W}/vault//evil.com/x.jpg`,
        `${W}/https://evil.com/x.jpg`, // open-proxy attempt
        `${W}/vault/a/b.jpg?tpl=../../x`, // unknown template
        `${W}/vault/a/b.jpg?tpl=huge.jpg`,
    ]) {
        assert.equal(buildOriginUrl(bad), null, bad);
    }
});

// --- Request handling ---------------------------------------------------------
test('first request fetches from Xano, second is served from cache', async () => {
    const { run, fetched } = setup();
    const url = `${W}/vault/a/b.jpg?tpl=large.jpg`;
    const first = await run(url);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-kb-cache'), 'MISS');
    assert.equal(await first.text(), 'JPEGDATA');
    const second = await run(`${url}&imgRetryTs=999`);
    assert.equal(second.headers.get('x-kb-cache'), 'HIT');
    assert.equal(await second.text(), 'JPEGDATA');
    assert.deepEqual(fetched, [`${X}/vault/a/b.jpg?tpl=large.jpg`]);
    assert.match(second.headers.get('cache-control'), /max-age=31536000/);
});

test('rejects POST and other methods', async () => {
    const { run, fetched } = setup();
    const res = await run(`${W}/vault/a/b.jpg`, 'POST');
    assert.equal(res.status, 405);
    assert.equal(fetched.length, 0);
});

test('never fetches for refused URLs', async () => {
    const { run, fetched } = setup();
    const res = await run(`${W}/api:WurmsjHX/user`);
    assert.equal(res.status, 404);
    assert.equal(fetched.length, 0);
});

test('does not cache or pass through non-image responses', async () => {
    const { run } = setup({ status: 200, type: 'text/html', body: '<script>x</script>' });
    const res = await run(`${W}/vault/a/b.jpg`);
    assert.equal(res.status, 502);
    assert.doesNotMatch(await res.text(), /script/);
});

test('passes Xano 404s through without caching them', async () => {
    const { run, fetched } = setup({ status: 404, type: 'text/plain', body: 'nope' });
    assert.equal((await run(`${W}/vault/a/b.jpg`)).status, 404);
    assert.equal((await run(`${W}/vault/a/b.jpg`)).status, 404);
    assert.equal(fetched.length, 2);
});

test('a Xano failure is not cached: the next request gets the photo', async () => {
    const { run, upstream, store } = setup({ status: 502, type: 'text/html', body: 'Bad Gateway' });
    const url = `${W}/vault/a/b.jpg?tpl=large.jpg`;
    const failed = await run(url);
    assert.equal(failed.status, 502);
    assert.equal(failed.headers.get('cache-control'), 'no-store');
    assert.equal(store.size, 0);
    Object.assign(upstream, { status: 200, type: 'image/jpeg', body: 'JPEGDATA' });
    const ok = await run(url);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'JPEGDATA');
});

test('ignores errors and redirects already cached under the plain or versioned URL', async () => {
    for (const status of [502, 303]) {
        const { run, store, options } = setup();
        const bad = () => new Response('bad', { status, headers: { 'content-type': 'text/html' } });
        store.set(`${X}/vault/a/b.jpg?tpl=large.jpg`, bad());
        store.set(`${X}/vault/a/b.jpg?tpl=large.jpg&kbcache=2`, bad());
        const res = await run(`${W}/vault/a/b.jpg?tpl=large.jpg`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('x-kb-cache'), 'MISS');
        assert.equal(options[0].cache, 'no-store'); // must not read fetch()'s own bad copy
        const again = await run(`${W}/vault/a/b.jpg?tpl=large.jpg`);
        assert.equal(again.headers.get('x-kb-cache'), 'HIT');
    }
});

test('HEAD returns headers only', async () => {
    const { run } = setup();
    const res = await run(`${W}/vault/a/b.jpg`, 'HEAD');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');
});
