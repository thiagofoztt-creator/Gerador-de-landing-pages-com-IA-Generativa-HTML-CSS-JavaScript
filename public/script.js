// Compatibilidade com páginas antigas que carregavam /script.js.
// O gerador atual concentra validação, Turnstile e prévia em /js/script.js.
void import('./js/script.js').catch(error => {
  console.error('Não foi possível carregar o gerador:', error);
  const status = document.getElementById('status');
  if (status) status.textContent = 'Não foi possível carregar o gerador. Atualize a página.';
});
