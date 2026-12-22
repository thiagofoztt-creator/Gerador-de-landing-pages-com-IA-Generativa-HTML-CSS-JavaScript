import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { TURNSTILE_TEST_SECRET, turnstileConfig, validTurnstileResult } from '../worker/turnstile-config.js';
import { validateAuthTurnstile } from '../worker/auth/turnstile.js';

const source = readFileSync(new URL('../public/js/turnstile.js', import.meta.url), 'utf8');
function ui(hostname) {
  const attributes = { 'data-sitekey': 'chave-producao' };
  const scripts = [];
  const status = { textContent: '' };
  const context = {
    window: { location: { hostname } },
    document: {
      querySelectorAll: () => [{ setAttribute: (key, value) => { attributes[key] = value; } }],
      getElementById: id => id === 'status' ? status : null,
      createElement: () => ({}), head: { appendChild: script => scripts.push(script) }
    }
  };
  runInNewContext(source, context);
  return { ...context, attributes, scripts, status };
}

test('widget usa chave oficial de teste só em hostnames de loopback exatos', () => {
  for (const hostname of ['localhost', '127.0.0.1', '[::1]']) {
    const local = ui(hostname);
    assert.equal(local.attributes['data-sitekey'], '1x00000000000000000000AA');
    assert.match(local.status.textContent, /teste local/);
    assert.equal(local.scripts.length, 1);
  }
  for (const hostname of ['site.example', 'localhost.site.example', '127.0.0.1.site.example']) {
    assert.equal(ui(hostname).attributes['data-sitekey'], 'chave-producao');
  }
});

test('widget explica falha de conexão, domínio e expiração e limpa erro ao concluir', () => {
  const context = ui('127.0.0.1');
  context.scripts[0].onerror();
  assert.match(context.status.textContent, /challenges.cloudflare.com/);
  context.window.thiagoTurnstileSuccess();
  assert.equal(context.window.thiagoTurnstileErrorMessage, '');
  assert.equal(context.status.textContent, '');
  context.window.thiagoTurnstileError('110200');
  assert.match(context.status.textContent, /endereço não está autorizado/);
  context.window.thiagoTurnstileExpired();
  assert.match(context.status.textContent, /expirou/);
});

test('secret de teste exige flag explícita e hostname local', () => {
  assert.equal(turnstileConfig({ TURNSTILE_TEST_MODE: 'true' }, 'localhost').secret, TURNSTILE_TEST_SECRET);
  assert.equal(turnstileConfig({ TURNSTILE_TEST_MODE: 'true', TURNSTILE_SECRET_KEY: 'real' }, 'site.example').secret, 'real');
  assert.equal(turnstileConfig({ TURNSTILE_SECRET_KEY: TURNSTILE_TEST_SECRET }, 'localhost').secret, '');
  assert.equal(turnstileConfig({ TURNSTILE_TEST_MODE: 'false' }, 'localhost').testMode, false);
});

test('contrato dummy é aceito somente no modo local e sucesso real exige hostname e action', () => {
  const dummy = { success: true, hostname: 'example.com' };
  assert.equal(validTurnstileResult(dummy, { hostname: 'localhost', testMode: true, action: 'register' }), true);
  assert.equal(validTurnstileResult(dummy, { hostname: 'localhost', testMode: false, action: 'register' }), false);
  assert.equal(validTurnstileResult(dummy, { hostname: 'site.example', testMode: true }), false);
  assert.equal(validTurnstileResult({ ...dummy, success: false }, { hostname: 'localhost', testMode: true }), false);
  const real = { success: true, hostname: 'site.example', action: 'register' };
  assert.equal(validTurnstileResult(real, { hostname: 'site.example', action: 'register' }), true);
  assert.equal(validTurnstileResult(real, { hostname: 'site.example', action: 'login' }), false);
  assert.equal(validTurnstileResult(real, { hostname: 'outro.example', action: 'register' }), false);
});

test('autenticação local continua chamando Siteverify e valida o contrato oficial de teste', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return Response.json({ success: true, hostname: 'example.com' });
  });
  const request = new Request('http://localhost:8787/api/auth/register');
  assert.equal(await validateAuthTurnstile(request, { TURNSTILE_TEST_MODE: 'true' }, 'XXXX.DUMMY.TOKEN.XXXX'), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.secret, TURNSTILE_TEST_SECRET);
  assert.equal(await validateAuthTurnstile(new Request('https://site.example/api/auth/register'), {
    TURNSTILE_TEST_MODE: 'true', TURNSTILE_SECRET_KEY: 'real'
  }, 'XXXX.DUMMY.TOKEN.XXXX'), false);
});
