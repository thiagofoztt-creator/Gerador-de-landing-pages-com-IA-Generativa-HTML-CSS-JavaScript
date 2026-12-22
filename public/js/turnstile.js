(() => {
  const widgets = document.querySelectorAll('.cf-turnstile');
  if (!widgets.length) return;
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(window.location.hostname);
  const status = document.getElementById('status') || document.getElementById('mensagem');

  window.thiagoTurnstileError = code => {
    let message = 'A verificação de segurança falhou. Atualize a página e tente novamente.';
    if (String(code) === '110200') message = 'Este endereço não está autorizado no Turnstile. Confira o domínio configurado.';
    else if (['110100', '110110'].includes(String(code))) message = 'A chave pública do Turnstile está inválida. Confira a configuração do site.';
    else if (String(code) === '200500' || code === 'network') message = 'Não foi possível conectar ao Cloudflare. Verifique a conexão e permita challenges.cloudflare.com no navegador.';
    window.thiagoTurnstileErrorMessage = message;
    if (status) status.textContent = message;
    return true;
  };
  window.thiagoTurnstileSuccess = () => {
    if (status && status.textContent === window.thiagoTurnstileErrorMessage) status.textContent = '';
    window.thiagoTurnstileErrorMessage = '';
  };
  window.thiagoTurnstileExpired = () => {
    window.thiagoTurnstileErrorMessage = 'A verificação expirou. Conclua o desafio novamente.';
    if (status) status.textContent = window.thiagoTurnstileErrorMessage;
  };
  for (const widget of widgets) {
    if (local) widget.setAttribute('data-sitekey', '1x00000000000000000000AA');
    if (widget.clientWidth > 0 && widget.clientWidth < 300) widget.setAttribute('data-size', 'compact');
    widget.setAttribute('data-error-callback', 'thiagoTurnstileError');
    widget.setAttribute('data-callback', 'thiagoTurnstileSuccess');
    widget.setAttribute('data-expired-callback', 'thiagoTurnstileExpired');
  }
  if (local && status) status.textContent = 'Verificação em modo de teste local.';
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
  script.async = true;
  script.defer = true;
  script.onerror = () => window.thiagoTurnstileError('network');
  document.head.appendChild(script);
})();
