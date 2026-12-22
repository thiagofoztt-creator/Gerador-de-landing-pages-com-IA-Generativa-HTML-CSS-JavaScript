import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/js/script.js', import.meta.url), 'utf8');

function setup({ token = 'turnstile-teste', response, readyState, hostname, withTools = false } = {}) {
  const listeners = new Map();
  const elements = new Map();
  let assigned = null;
  let stored = null;
  let resets = 0;
  const downloads = [];
  const blobs = [];
  const revoked = [];

  function element(id = '') {
    return {
      id, textContent: '', value: '', disabled: false, hidden: false,
      style: {}, srcdoc: '', attributes: {}, children: [], dataset: {},
      setAttribute(k, v) { this.attributes[k] = v; },
      getAttribute(k) { return this.attributes[k]; },
      appendChild(child) { this.children.push(child); },
      addEventListener(type, handler) { listeners.set(id + ':' + type, handler); },
      focus() { this.focused = true; },
      click() { if (id === 'download-anchor') downloads.push({ href: this.href, filename: this.download }); },
      remove() { this.removed = true; }
    };
  }
  for (const id of ['btnGerar', 'prompt', 'status', 'resultado', 'preview']) {
    elements.set(id, element(id));
  }
  const suggestions = [];
  const menuLink = element('menu-link');
  if (withTools) {
    for (const id of ['prompt-count', 'download-site', 'generate-label', 'result-actions', 'menu-toggle', 'mobile-menu']) elements.set(id, element(id));
    elements.get('generate-label').textContent = 'Gerar minha página';
    elements.get('mobile-menu').hidden = true;
    elements.get('mobile-menu').querySelectorAll = () => [menuLink];
    const suggestion = element('example');
    suggestion.setAttribute('data-prompt', 'Landing page elegante para uma construtora.');
    suggestions.push(suggestion);
  }
  const context = {
    document: {
      readyState,
      getElementById: id => elements.get(id),
      createElement: tag => element(tag === 'a' ? 'download-anchor' : 'editor'),
      querySelectorAll: () => suggestions,
      body: element('body'),
      addEventListener: (type, listener) => listener()
    },
    sessionStorage: { setItem: (k, v) => { stored = { k, v }; } },
    window: {
      addEventListener: (type, handler) => listeners.set('window:' + type, handler),
      turnstile: { getResponse: () => token, reset: () => { resets++; } },
      location: { hostname, assign: url => { assigned = url; } }
    },
    fetch: response || (async () => Response.json({ codigo: '<html>ok</html>' })),
    Blob,
    URL: { createObjectURL: blob => { blobs.push(blob); return 'blob:projeto-teste'; }, revokeObjectURL: url => revoked.push(url) },
    setTimeout: callback => callback(),
    console: { error() {} }
  };
  runInNewContext(source, context);
  const click = async () => listeners.get('btnGerar:click')();
  return { elements, listeners, click, suggestions, downloads, blobs, revoked, assigned: () => assigned, stored: () => stored, resets: () => resets };
}

test('servidor estático local sem API orienta abrir o backend em vez de mostrar erro genérico', async () => {
  const c = setup({ hostname: '127.0.0.1', response: async () => new Response('Não encontrado', { status: 404 }) });
  c.elements.get('prompt').value = 'Uma página de testes';
  await c.click();
  assert.match(c.elements.get('status').textContent, /npm start.*3000/);
  assert.equal(c.elements.get('btnGerar').disabled, false);
});

test('bloqueia prompt curto antes da chamada de rede', async () => {
  const c = setup({ response: async () => { throw new Error('Não deveria chamar rede'); } });
  c.elements.get('prompt').value = 'abc';
  await c.click();
  assert.match(c.elements.get('status').textContent, /entre 5 e 500/);
});

test('não envia sem token do Turnstile', async () => {
  const c = setup({ token: '', response: async () => { throw new Error('Chamada não esperada'); } });
  c.elements.get('prompt').value = 'Uma página sobre tecnologia';
  await c.click();
  assert.match(c.elements.get('status').textContent, /verificação de segurança/);
});

test('gera HTML com sandbox e permite abrir editor', async () => {
  let chamada;
  const c = setup({ response: async (url, opts) => {
    chamada = { url, opts };
    return Response.json({ codigo: '<html>ok</html>' });
  } });
  c.elements.get('prompt').value = 'Landing page de tecnologia';
  await c.click();
  assert.equal(chamada.url, '/gerar');
  assert.equal(chamada.opts.method, 'POST');
  assert.equal(JSON.parse(chamada.opts.body).turnstileToken, 'turnstile-teste');
  assert.equal(c.elements.get('preview').attributes.sandbox, '');
  assert.equal(c.elements.get('preview').srcdoc, '<html>ok</html>');
  assert.equal(c.elements.get('resultado').style.display, 'block');
  assert.equal(c.elements.get('btnGerar').disabled, false);
  await c.listeners.get('editor:click')();
  assert.equal(c.assigned(), '/editor.html');
  assert.deepEqual(c.stored(), { k: 'thiagoia-editor-html-v1', v: '<html>ok</html>' });
  assert.equal(c.resets(), 1);
});

test('mostra erro de API JSON e restaura botão', async () => {
  const c = setup({ response: async () => Response.json({ erro: 'Limite diário de 50 gerações atingido.' }, { status: 429 }) });
  c.elements.get('prompt').value = 'Landing page de tecnologia';
  await c.click();
  assert.equal(c.elements.get('status').textContent, 'Limite diário de 50 gerações atingido.');
  assert.equal(c.elements.get('btnGerar').disabled, false);
  assert.equal(c.elements.get('resultado').style.display, 'none');
});

test('trata resposta HTML inesperada sem lançar erro ao usuário', async () => {
  const c = setup({ response: async () => new Response('<html>erro</html>', { status: 502, headers: { 'content-type': 'text/html' } }) });
  c.elements.get('prompt').value = 'Landing page de tecnologia';
  await c.click();
  assert.match(c.elements.get('status').textContent, /resposta inesperada.*502/);
  assert.equal(c.elements.get('btnGerar').disabled, false);
});

test('inicializa também quando carregado após DOMContentLoaded', async () => {
  const c = setup({ readyState: 'complete' });
  c.elements.get('prompt').value = 'Landing page de tecnologia';
  await c.click();
  assert.equal(c.elements.get('preview').srcdoc, '<html>ok</html>');
});

test('rejeita resposta JSON nula com mensagem legível e libera o botão', async () => {
  const c = setup({ response: async () => Response.json(null) });
  c.elements.get('prompt').value = 'Landing page de tecnologia';
  await c.click();
  assert.equal(c.elements.get('status').textContent, 'A IA não retornou código válido.');
  assert.equal(c.elements.get('btnGerar').disabled, false);
});

test('exemplo preenche a descrição sem enviar a rede e atualiza contador com edição manual', () => {
  const c = setup({ withTools: true, response: async () => assert.fail('Exemplo não deve iniciar uma geração') });
  assert.equal(c.elements.get('prompt-count').textContent, '0');
  c.listeners.get('example:click')();
  assert.equal(c.elements.get('prompt').value, c.suggestions[0].getAttribute('data-prompt'));
  assert.equal(c.elements.get('prompt-count').textContent, String(c.elements.get('prompt').value.length));
  assert.equal(c.elements.get('prompt').focused, true);
  c.elements.get('prompt').value = 'Descrição atualizada';
  c.listeners.get('prompt:input')();
  assert.equal(c.elements.get('prompt-count').textContent, '20');
});

test('envios repetidos durante a geração não duplicam consumo e os controles são restaurados', async () => {
  let resolve;
  let calls = 0;
  const pending = new Promise(done => { resolve = done; });
  const c = setup({ withTools: true, response: () => { calls++; return pending; } });
  c.elements.get('prompt').value = 'Página de uma construtora';
  const first = c.click();
  await c.click();
  assert.equal(calls, 1);
  assert.equal(c.elements.get('btnGerar').attributes['aria-busy'], 'true');
  assert.equal(c.elements.get('prompt').readOnly, true);
  assert.equal(c.suggestions[0].disabled, true);
  resolve(Response.json({ codigo: '<html>projeto</html>' }));
  await first;
  assert.equal(c.elements.get('btnGerar').attributes['aria-busy'], 'false');
  assert.equal(c.elements.get('prompt').readOnly, false);
  assert.equal(c.suggestions[0].disabled, false);
  assert.equal(c.elements.get('generate-label').textContent, 'Gerar minha página');
});

test('falha em nova geração preserva prévia anterior, edição e download', async () => {
  let calls = 0;
  const c = setup({ withTools: true, response: async () => ++calls === 1
    ? Response.json({ codigo: '<html>primeiro projeto</html>' })
    : Response.json({ erro: 'Cota atingida.' }, { status: 429 }) });
  c.elements.get('prompt').value = 'Uma página profissional';
  await c.click();
  await c.click();
  assert.equal(c.elements.get('preview').srcdoc, '<html>primeiro projeto</html>');
  assert.equal(c.elements.get('resultado').style.display, 'block');
  assert.match(c.elements.get('status').textContent, /Cota atingida.*preservada/);
  assert.equal(c.elements.get('download-site').disabled, false);
  await c.listeners.get('editor:click')();
  assert.equal(c.stored().v, '<html>primeiro projeto</html>');
});

test('download contém o HTML gerado completo e libera a URL temporária', async () => {
  const c = setup({ withTools: true });
  c.elements.get('prompt').value = 'Uma página profissional';
  await c.click();
  c.listeners.get('download-site:click')();
  assert.deepEqual(c.downloads, [{ href: 'blob:projeto-teste', filename: 'meu-site.html' }]);
  assert.equal(await c.blobs[0].text(), '<html>ok</html>');
  assert.deepEqual(c.revoked, ['blob:projeto-teste']);
});

test('menu móvel expõe estado acessível e fecha ao navegar ou pressionar Escape', () => {
  const c = setup({ withTools: true });
  c.listeners.get('menu-toggle:click')();
  assert.equal(c.elements.get('mobile-menu').hidden, false);
  assert.equal(c.elements.get('menu-toggle').attributes['aria-expanded'], 'true');
  c.listeners.get('menu-link:click')();
  assert.equal(c.elements.get('mobile-menu').hidden, true);
  c.listeners.get('menu-toggle:click')();
  c.listeners.get('window:keydown')({ key: 'Escape' });
  assert.equal(c.elements.get('menu-toggle').attributes['aria-expanded'], 'false');
});
