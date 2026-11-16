import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');

function extractAppScript(html) {
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map((m) => ({ attrs: m[0].slice(0, m[0].indexOf('>')), body: m[1].trim() }))
    .filter((s) => !/\bsrc\s*=/.test(s.attrs) && !/application\/ld\+json/i.test(s.attrs) && s.body.length > 0);
  assert.ok(scripts.length >= 1, 'Expected inline JS script in index.html');
  return scripts;
}

function buildCoreHarness(html) {
  const scripts = extractAppScript(html);
  const mainBody = scripts[scripts.length - 1].body;
  const startMarker = 'const SALT_LENGTH = 16;';
  const endMatch = /\/\/ =+\r?\n\s*\/\/ 3B\./.exec(mainBody);
  const i0 = mainBody.indexOf(startMarker);
  const i1 = endMatch ? endMatch.index : -1;
  assert.ok(i0 >= 0 && i1 > i0, 'Expected crypto and packet helpers inside main script');
  const snippet = mainBody.slice(i0, i1);

  const ctx = {
    Uint8Array,
    Uint32Array,
    Int32Array,
    DataView,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    JSON,
    Math,
    Date,
    Error,
    Array,
    window: { crypto: null },
  };
  vm.createContext(ctx);
  vm.runInContext(
    `${snippet}
    this.__exports = { PureCrypto, serializeStegoPacket, encryptBytesAESGCM, decryptBytesAESGCM, NONCE_LENGTH, SALT_LENGTH };`,
    ctx
  );
  return ctx;
}

test('StegoReveal inline scripts and JSON-LD/manifest parse cleanly', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /Math\.random\(\) \* 256/, 'Insecure Math.random CSPRNG fallback must be removed');
  assert.match(html, /encrypted \? nonceLen !== NONCE_LENGTH : nonceLen !== 0/, 'Strict nonceLen validation present');
  assert.match(html, /function clearMediaPreviews\(\)/, 'Media ObjectURL revocation helper present');
  assert.match(html, /tag === 'input' \|\| tag === 'textarea'/, 'Input paste guard present');

  const allScripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map((m) => ({ attrs: m[0].slice(0, m[0].indexOf('>')), body: m[1].trim() }))
    .filter((s) => !/\bsrc\s*=/.test(s.attrs) && s.body.length > 0);

  for (const s of allScripts) {
    if (/application\/ld\+json/i.test(s.attrs)) {
      assert.doesNotThrow(() => JSON.parse(s.body), 'JSON-LD must parse');
    } else {
      assert.doesNotThrow(() => new vm.Script(s.body), 'Inline JS must parse cleanly');
    }
  }

  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(root, 'site.webmanifest'), 'utf8')));
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')));
});

test('StegoReveal PureCrypto rejects non-12-byte IVs and fails closed without CSPRNG', async () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const ctx = buildCoreHarness(html);
  const { PureCrypto, encryptBytesAESGCM } = ctx.__exports;

  const key = new Uint8Array(32).fill(7);
  const pt = new TextEncoder().encode('hello stegoreveal');
  const validIv = new Uint8Array(12).fill(3);
  const ct = PureCrypto.encryptGCM(key, validIv, pt);
  assert.deepEqual(PureCrypto.decryptGCM(key, validIv, ct), pt);

  assert.throws(() => PureCrypto.decryptGCM(key, new Uint8Array(0), ct));
  assert.throws(() => PureCrypto.decryptGCM(key, new Uint8Array(16), ct));

  await assert.rejects(
    () => encryptBytesAESGCM(pt, 'secret-pass'),
    /Secure cryptographic RNG/i
  );
});
