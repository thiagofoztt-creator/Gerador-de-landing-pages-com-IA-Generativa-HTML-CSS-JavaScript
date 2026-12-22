import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('configuração local habilita geração e usa apenas rotas no roteamento de assets', () => {
  const config = JSON.parse(readFileSync(new URL('../wrangler.local.jsonc', import.meta.url), 'utf8'));
  assert.equal(config.vars.ENABLE_GENERATION, 'true');
  assert.equal(config.vars.TURNSTILE_TEST_MODE, 'true');
  assert.equal(config.assets.run_worker_first.length, 2);
  assert.ok(config.assets.run_worker_first.includes('/gerar'), 'A rota /gerar precisa passar pelo Worker.');
  assert.ok(config.assets.run_worker_first.includes('/api/*'), 'As rotas /api/* precisam passar pelo Worker.');
  assert.ok(config.assets.run_worker_first.every(route => typeof route === 'string' && route.startsWith('/')), 'Use apenas rotas nesse campo; chaves pertencem aos arquivos privados de ambiente.');
});
