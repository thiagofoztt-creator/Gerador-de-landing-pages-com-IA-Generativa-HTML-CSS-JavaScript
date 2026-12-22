import test from 'node:test';
import assert from 'node:assert/strict';
import { generateGeminiContent } from '../services/geminiHttp.js';

const primary = 'gemini-2.5-flash';
const fallback = 'gemini-3.5-flash-lite';
const contents = [{ role: 'user', parts: [{ text: 'Crie uma página de construção civil.' }] }];
const generationConfig = { maxOutputTokens: 16384 };
const base = { apiKey: ' chave-ficticia ', model: primary, contents, generationConfig, sleep: async () => {} };

test('503 tenta modelo alternativo preservando conteúdo, cabeçalhos e resposta sem analisar corpo', async () => {
  const calls = [];
  const delays = [];
  const expected = new Response('<html><body>Site gerado</body></html>');
  const result = await generateGeminiContent({ ...base, sleep: async ms => delays.push(ms), fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return calls.length === 1 ? new Response('Indisponível', { status: 503 }) : expected;
  } });
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /gemini-2\.5-flash:generateContent$/);
  assert.match(calls[1].url, /gemini-3\.5-flash-lite:generateContent$/);
  for (const call of calls) {
    assert.deepEqual(JSON.parse(call.options.body), { contents, generationConfig });
    assert.equal(call.options.headers['x-goog-api-key'], 'chave-ficticia');
    assert.equal(call.options.headers['Content-Type'], 'application/json');
    assert.ok(call.options.signal instanceof AbortSignal);
  }
  assert.deepEqual(delays, [750]);
  assert.equal(result.response, expected);
  assert.equal(result.response.bodyUsed, false);
  assert.equal(result.modelUsed, fallback);
  assert.equal(result.usedFallback, true);
});

test('configuração por modelo aplica parâmetros próprios em cada tentativa', async () => {
  const calls = [];
  await generateGeminiContent({ ...base,
    generationConfig: model => model === primary
      ? { thinkingConfig: { thinkingBudget: 0 }, maxOutputTokens: 16384 }
      : { thinkingConfig: { thinkingLevel: 'MINIMAL' }, maxOutputTokens: 16384 },
    fetchImpl: async (url, options) => {
      calls.push(JSON.parse(options.body));
      return new Response('', { status: calls.length === 1 ? 503 : 200 });
    }
  });
  assert.deepEqual(calls[0].generationConfig.thinkingConfig, { thinkingBudget: 0 });
  assert.deepEqual(calls[1].generationConfig.thinkingConfig, { thinkingLevel: 'MINIMAL' });
  assert.deepEqual(calls[0].contents, calls[1].contents);
});

test('indisponibilidade em ambos os modelos retorna o último HTTP e para após duas chamadas', async () => {
  let calls = 0;
  const result = await generateGeminiContent({ ...base, fetchImpl: async () => {
    calls++;
    return new Response('Sem capacidade', { status: 503 });
  } });
  assert.equal(calls, 2);
  assert.equal(result.response.status, 503);
  assert.equal(await result.response.text(), 'Sem capacidade');
  assert.equal(result.usedFallback, true);
});

for (const status of [500, 502, 504]) {
  test(`HTTP ${status} permite uma tentativa no modelo alternativo`, async () => {
    let calls = 0;
    const result = await generateGeminiContent({ ...base, fetchImpl: async () => {
      calls++;
      return new Response('', { status: calls === 1 ? status : 200 });
    } });
    assert.equal(calls, 2);
    assert.equal(result.response.status, 200);
    assert.equal(result.usedFallback, true);
  });
}

for (const status of [400, 401, 402, 403, 404, 429]) {
  test(`HTTP ${status} não troca de modelo nem repete a solicitação`, async () => {
    let calls = 0;
    let sleeps = 0;
    const expected = new Response('Erro do provedor', { status });
    const result = await generateGeminiContent({ ...base, sleep: async () => { sleeps++; }, fetchImpl: async () => {
      calls++; return expected;
    } });
    assert.equal(calls, 1);
    assert.equal(sleeps, 0);
    assert.equal(result.response, expected);
    assert.equal(result.usedFallback, false);
  });
}

test('erro de conexão permite alternativa e erro final é preservado se a rede falhar novamente', async () => {
  let calls = 0;
  const result = await generateGeminiContent({ ...base, fetchImpl: async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    return Response.json({ candidates: [] });
  } });
  assert.equal(calls, 2);
  assert.equal(result.modelUsed, fallback);
  const last = new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
  calls = 0;
  await assert.rejects(generateGeminiContent({ ...base, fetchImpl: async () => {
    calls++;
    throw calls === 1 ? new TypeError('fetch failed') : last;
  } }), error => error === last);
  assert.equal(calls, 2);
});

test('modelo alternativo igual ou desativado não causa repetição', async () => {
  for (const fallbackModel of [primary, null, '']) {
    let calls = 0;
    const result = await generateGeminiContent({ ...base, fallbackModel, fetchImpl: async () => {
      calls++; return new Response('', { status: 503 });
    } });
    assert.equal(calls, 1);
    assert.equal(result.usedFallback, false);
  }
});

test('HTTP de sucesso malformado é devolvido ao chamador sem nova geração', async () => {
  let calls = 0;
  const result = await generateGeminiContent({ ...base, fetchImpl: async () => {
    calls++; return new Response('{json incompleto');
  } });
  assert.equal(calls, 1);
  assert.equal(await result.response.text(), '{json incompleto');
});

function delayedFetch(calls) {
  return async (url, { signal }) => {
    calls.push(url);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response('resposta tardia')), 1000);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(signal.reason);
      }, { once: true });
    });
  };
}

test('timeout por tentativa tenta a alternativa, respeitando o teto de duas chamadas', async () => {
  const calls = [];
  await assert.rejects(generateGeminiContent({
    ...base, attemptTimeoutMs: 10, totalTimeoutMs: 1000, backoffMs: 0,
    fetchImpl: delayedFetch(calls)
  }), { name: 'TimeoutError' });
  assert.equal(calls.length, 2);
});

test('orçamento global interrompe a primeira tentativa sem iniciar uma chamada adicional', async () => {
  const calls = [];
  const start = Date.now();
  await assert.rejects(generateGeminiContent({ ...base, attemptTimeoutMs: 100, totalTimeoutMs: 15,
    fetchImpl: delayedFetch(calls)
  }), { name: 'TimeoutError' });
  assert.equal(calls.length, 1);
  assert.ok(Date.now() - start < 500, 'O limite global precisa encerrar a espera.');
});

test('orçamento global também limita a espera antes da alternativa', async () => {
  let calls = 0;
  await assert.rejects(generateGeminiContent({ ...base, sleep: undefined, totalTimeoutMs: 15, backoffMs: 1000,
    fetchImpl: async () => {
      calls++;
      return new Response('', { status: 503 });
    }
  }), { name: 'TimeoutError' });
  assert.equal(calls, 1);
});

test('erro local sem indicação de falha de rede não inicia alternativa', async () => {
  let calls = 0;
  const error = new TypeError('URL ou opção de fetch inválida');
  await assert.rejects(generateGeminiContent({ ...base, fetchImpl: async () => {
    calls++;
    throw error;
  } }), received => received === error);
  assert.equal(calls, 1);
});

test('falha local ao montar configuração não gera chamadas pagas ou fallback', async () => {
  let calls = 0;
  const error = new Error('Configuração inválida');
  await assert.rejects(generateGeminiContent({ ...base, generationConfig: () => { throw error; },
    fetchImpl: async () => { calls++; return new Response(''); }
  }), received => received === error);
  assert.equal(calls, 0);
});
