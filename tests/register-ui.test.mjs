import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../public/cadastro-teste.html', import.meta.url), 'utf8');
const source = /<script>\s*([\s\S]*?)<\/script>/.exec(html)[1];

function setup(turnstile, fetcher = async () => Response.json({ erro: 'Cadastro indisponível.' }, { status: 503 })) {
  let submit;
  const nodes = new Map(['cadastro', 'mensagem', 'enviar', 'senha', 'confirmar', 'nome', 'email']
    .map(id => [id, { value: '', textContent: '', disabled: false,
      addEventListener(type, handler) { if (type === 'submit') submit = handler; }, reset() {} }]));
  nodes.get('senha').value = nodes.get('confirmar').value = 'Senha-de-teste-123';
  runInNewContext(source, {
    document: { getElementById: id => nodes.get(id) },
    window: { turnstile }, fetch: fetcher
  });
  return { nodes, submit: () => submit({ preventDefault() {} }) };
}

test('cadastro informa widget Turnstile ainda não inicializado sem rejeitar submit', async () => {
  const ui = setup({ getResponse() { throw new Error('Widget não inicializado'); } }, async () => {
    assert.fail('Não deve enviar cadastro sem token');
  });
  await ui.submit();
  assert.match(ui.nodes.get('mensagem').textContent, /ainda não está pronta/);
  assert.equal(ui.nodes.get('enviar').disabled, false);
});

test('falha ao reiniciar Turnstile não esconde resultado nem rejeita submit', async () => {
  const ui = setup({ getResponse: () => 'token', reset() { throw new Error('Widget removido'); } });
  await ui.submit();
  assert.equal(ui.nodes.get('mensagem').textContent, 'Cadastro indisponível.');
  assert.equal(ui.nodes.get('enviar').disabled, false);
});

test('cadastro sem métodos do Turnstile mostra instrução de segurança', async () => {
  const ui = setup({});
  await ui.submit();
  assert.match(ui.nodes.get('mensagem').textContent, /Conclua a verificação/);
});
