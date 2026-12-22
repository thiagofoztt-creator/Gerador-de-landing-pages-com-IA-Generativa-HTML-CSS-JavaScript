function iniciarGerador() {
  const menuToggle = document.getElementById('menu-toggle');
  const mobileMenu = document.getElementById('mobile-menu');
  if (menuToggle && mobileMenu) {
    const closeMenu = () => {
      mobileMenu.hidden = true;
      menuToggle.setAttribute('aria-expanded', 'false');
      menuToggle.setAttribute('aria-label', 'Abrir menu');
    };
    menuToggle.addEventListener('click', () => {
      const open = mobileMenu.hidden;
      mobileMenu.hidden = !open;
      menuToggle.setAttribute('aria-expanded', String(open));
      menuToggle.setAttribute('aria-label', open ? 'Fechar menu' : 'Abrir menu');
    });
    for (const link of mobileMenu.querySelectorAll?.('a') || []) link.addEventListener('click', closeMenu);
    window.addEventListener?.('keydown', event => { if (event.key === 'Escape') closeMenu(); });
  }

  const botao = document.getElementById('btnGerar');
  const campo = document.getElementById('prompt');
  const status = document.getElementById('status');
  const resultado = document.getElementById('resultado');
  const preview = document.getElementById('preview');
  if (!botao || !campo || !status || !resultado || !preview) {
    console.error('Elementos da interface não encontrados.');
    return;
  }
  preview.setAttribute('sandbox', '');
  const label = document.getElementById('generate-label') || botao;
  const originalLabel = label.textContent || 'Gerar minha página';
  const count = document.getElementById('prompt-count');
  const download = document.getElementById('download-site');
  const suggestions = document.querySelectorAll?.('[data-prompt]') || [];
  let generating = false;

  function message(text, state = 'error') {
    status.textContent = text;
    status.setAttribute('data-state', state);
  }
  function updateCount() {
    if (count) count.textContent = String(campo.value.length);
  }
  campo.addEventListener('input', updateCount);
  updateCount();
  for (const suggestion of suggestions) {
    suggestion.addEventListener('click', () => {
      if (generating) return;
      campo.value = (suggestion.getAttribute?.('data-prompt') || suggestion.dataset?.prompt || '').slice(0, 500);
      updateCount();
      campo.focus?.();
    });
  }

  const editorBtn = document.createElement('button');
  editorBtn.type = 'button';
  editorBtn.textContent = 'Personalizar no editor ↗';
  editorBtn.className = 'button button-secondary editor-action';
  editorBtn.hidden = true;
  (document.getElementById('result-actions') || resultado).appendChild(editorBtn);
  editorBtn.addEventListener('click', () => {
    if (!preview.srcdoc || generating) return;
    try { sessionStorage.setItem('thiagoia-editor-html-v1', preview.srcdoc); }
    catch { message('Armazenamento indisponível. Baixe o HTML para guardar sua página.'); return; }
    window.location.assign('/editor.html');
  });

  download?.addEventListener('click', () => {
    if (!preview.srcdoc || generating) return;
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      message('O download não está disponível neste navegador. Abra o editor para guardar sua página.'); return;
    }
    let url;
    let anchor;
    try {
      url = URL.createObjectURL(new Blob([preview.srcdoc], { type: 'text/html;charset=utf-8' }));
      anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'meu-site.html';
      document.body.appendChild(anchor);
      anchor.click();
      message('Download solicitado. Guarde o HTML para manter uma cópia do seu projeto.', 'success');
    } catch {
      message('Não foi possível baixar o HTML. Abra o editor e tente exportar por lá.');
    } finally {
      anchor?.remove();
      if (url) {
        if (typeof setTimeout === 'function') setTimeout(() => URL.revokeObjectURL(url), 1500);
        else URL.revokeObjectURL(url);
      }
    }
  });

  async function generate() {
    if (generating) return;
    const descricao = campo.value.trim();
    if (descricao.length < 5 || descricao.length > 500) {
      message('Digite uma descrição entre 5 e 500 caracteres.'); campo.focus?.(); return;
    }
    if (typeof window.turnstile?.getResponse !== 'function') {
      message('A verificação de segurança não carregou. Atualize a página.'); return;
    }
    let turnstileToken = '';
    try { turnstileToken = window.turnstile.getResponse() || ''; }
    catch (erro) { console.error('Erro no Turnstile:', erro); }
    if (!turnstileToken) { message(window.thiagoTurnstileErrorMessage || 'Conclua a verificação de segurança.'); return; }

    generating = true;
    const previousPage = preview.srcdoc;
    botao.disabled = true;
    campo.readOnly = true;
    editorBtn.disabled = true;
    if (download) download.disabled = true;
    for (const suggestion of suggestions) suggestion.disabled = true;
    label.textContent = 'Criando sua página...';
    botao.setAttribute('aria-busy', 'true');
    resultado.setAttribute('aria-busy', 'true');
    if (!previousPage) resultado.style.display = 'none';
    message('A IA está criando sua página. Aguarde alguns instantes.', 'loading');
    try {
      const resposta = await fetch('/gerar', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ descricao, turnstileToken })
      });
      if ([404, 405].includes(resposta.status) && ['localhost', '127.0.0.1', '[::1]'].includes(window.location?.hostname)) {
        throw new Error('Este servidor local não oferece a API de geração. Use npm start (porta 3000) ou npm run dev (porta 8787).');
      }
      const tipoResposta = resposta.headers?.get('content-type') || '';
      if (!tipoResposta.toLowerCase().includes('application/json')) {
        throw new Error(`O servidor retornou uma resposta inesperada (HTTP ${resposta.status}).`);
      }
      let dados;
      try { dados = await resposta.json(); }
      catch { throw new Error('O servidor enviou JSON inválido.'); }
      if (!resposta.ok) throw new Error(typeof dados?.erro === 'string' ? dados.erro : 'Não foi possível criar a página. Tente novamente.');
      if (typeof dados?.codigo !== 'string' || !dados.codigo.trim()) throw new Error('A IA não retornou código válido.');
      preview.srcdoc = dados.codigo;
      resultado.style.display = 'block';
      editorBtn.hidden = false;
      message('Sua página está pronta. Explore a prévia, personalize no editor ou baixe o HTML.', 'success');
      resultado.scrollIntoView?.({ behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    } catch (erro) {
      message((erro.message || 'Não foi possível gerar a página.') + (previousPage ? ' Sua página anterior foi preservada na prévia.' : ''));
      console.error('Erro na geração:', erro);
    } finally {
      generating = false;
      botao.disabled = false;
      campo.readOnly = false;
      editorBtn.disabled = false;
      if (download) download.disabled = false;
      for (const suggestion of suggestions) suggestion.disabled = false;
      label.textContent = originalLabel;
      botao.setAttribute('aria-busy', 'false');
      resultado.setAttribute('aria-busy', 'false');
      try { window.turnstile?.reset?.(); }
      catch (erro) { console.error('Erro ao reiniciar Turnstile:', erro); }
    }
  }
  botao.addEventListener('click', generate);
  campo.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      generate();
    }
  });
}

if (!document.readyState || document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', iniciarGerador, { once: true });
} else {
  iniciarGerador();
}
