import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { randomUUID } from 'node:crypto';

const editorSource = readFileSync(new URL('../public/js/editor.js', import.meta.url), 'utf8');
const listSource = readFileSync(new URL('../public/js/projetos.js', import.meta.url), 'utf8');
const KEY = 'thiagoia-projects-v1';
const LEGACY = 'thiagoia-editor-html-v1';

function setup(seed = {}, temporary = {}) {
  const values = new Map(Object.entries(seed));
  const session = new Map(Object.entries(temporary));
  const writes = [];
  const nodes = new Map();
  function element() {
    return {
      value: '', textContent: '', children: [], dataset: {}, listeners: {},
      addEventListener(type, handler) { this.listeners[type] = handler; },
      setAttribute() {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; }
    };
  }
  for (const id of ['code', 'preview', 'status', 'element-choice', 'element-text', 'save', 'projects', 'message']) {
    nodes.set(id, element());
  }
  const context = {
    document: {
      getElementById: id => nodes.get(id) || null,
      createElement: element,
      querySelectorAll: () => []
    },
    window: { location: { search: '' }, history: { replaceState() {} } },
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem(key, value) { writes.push(key); values.set(key, String(value)); }
    },
    sessionStorage: {
      getItem: key => session.get(key) ?? null,
      removeItem: key => session.delete(key)
    },
    DOMParser: class {
      parseFromString(html) {
        return { title: /<title>(.*?)<\/title>/i.exec(html)?.[1] || '',
          body: { querySelectorAll: () => [] } };
      }
    },
    crypto: { randomUUID }, URLSearchParams,
    console: { error() {}, warn() {} }
  };
  return { context, nodes, values, writes };
}

test('salvar novo site cria projeto independente e novos salvamentos atualizam o mesmo registro', async () => {
  const original = { id: 'original', name: 'Original', html: '<html>Primeiro</html>' };
  const html = '<html><head><title>Novo site</title></head><body>Novo</body></html>';
  const ui = setup({ [KEY]: JSON.stringify([original]), 'thiagoia-legacy-imported-v1': 'yes' }, { [LEGACY]: html });
  runInNewContext(editorSource, ui.context);
  ui.nodes.get('save').listeners.click();
  let saved = JSON.parse(ui.values.get(KEY));
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[0], original);
  assert.equal(saved[1].name, 'Novo site');
  assert.equal(saved[1].html, html);
  const id = saved[1].id;
  assert.ok(id);

  ui.nodes.get('code').value = '<html>Atualizado</html>';
  ui.nodes.get('save').listeners.click();
  saved = JSON.parse(ui.values.get(KEY));
  assert.equal(saved.length, 2);
  assert.equal(saved[1].id, id);
  assert.equal(saved[1].html, '<html>Atualizado</html>');
  assert.deepEqual(saved[0], original);
  assert.match(ui.nodes.get('status').textContent, /Meus Projetos/);
});

for (const invalid of ['{json quebrado', '[null]', '{"outro":"formato"}']) {
  test('listagem e migração preservam dados locais inválidos: ' + invalid, () => {
    const ui = setup({ [KEY]: invalid, [LEGACY]: '<html><title>Legado</title></html>' });
    runInNewContext(listSource, ui.context);
    assert.equal(ui.values.get(KEY), invalid);
    assert.deepEqual(ui.writes, []);
    assert.match(ui.nodes.get('message').textContent, /preservados/);
    assert.equal(ui.nodes.get('projects').children.length, 1);
  });

  test('editor não substitui lista inválida ao salvar novo site: ' + invalid, () => {
    const ui = setup({ [KEY]: invalid }, { [LEGACY]: '<html>Novo</html>' });
    runInNewContext(editorSource, ui.context);
    ui.nodes.get('save').listeners.click();
    assert.equal(ui.values.get(KEY), invalid);
    assert.deepEqual(ui.writes, []);
    assert.match(ui.nodes.get('status').textContent, /Não foi possível salvar/);
  });
}
