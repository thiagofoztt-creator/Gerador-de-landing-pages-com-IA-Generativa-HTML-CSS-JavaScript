# SonarQube Cloud e cobertura

O workflow `.github/workflows/sonar-coverage-ci.yml` executa verificacao de
sintaxe, testes unitarios, integracao, DOM, E2E, auditoria de dependencias,
cobertura e Quality Gate em PRs para `main`, pushes para `main` e
execucoes manuais na branch `main`. A versao candidata deve ser analisada
em PR draft, sem merge e sem deploy. Os demais workflows de testes
continuam independentes.

## Configuracao

- `sonar-project.properties` declara organizacao, projeto, escopo e exclusoes.
  Os testes de `worker/` e `tests/` sao classificados como testes; nenhum
  codigo de aplicacao foi excluido para elevar cobertura.
- O scanner importa `coverage/lcov.info` e `coverage/admin-ui/lcov.info`.
  Ambos precisam corresponder ao codigo atual, sem sobreposicao.
- O CI usa Node.js 24 e `npm ci --ignore-scripts`; nao instala dependencias
  temporarias nem modifica o lockfile.
- Configure `SONAR_TOKEN` como GitHub Actions secret, sem imprimir valores.
  Desative Automatic Analysis no SonarCloud quando usar o scanner.
- O workflow nao executa deploy. Verifique integracoes externas do Cloudflare
  antes de autorizar qualquer push ou PR.

## Reproduzir localmente

Execute em uma copia isolada, sem credenciais reais:

```powershell
npm ci --ignore-scripts
npm test
npm run test:coverage
node scripts/verify-coverage-reports.mjs
npm run test:e2e
npm audit
npm run deploy:check
```

Instale o Chromium do Playwright, se ainda nao estiver disponivel e somente
se autorizado: `npx playwright install chromium`.

O Vitest exige statements, branches, functions e lines >= 90% em cada
conjunto instrumentado (Worker/public/js e painel administrativo). O
verificador valida ambos os relatórios LCOV e os resumos JSON com as quatro
metricas. O codigo de saida do Vitest continua obrigatorio; a mera validade
dos arquivos nao comprova que os limites foram aprovados. Statements nao
sao inferidos do LCOV.

Os testes Node executados por `npm run test:unit` nao estao instrumentados
pelo Vitest, portanto a cobertura local nao e a cobertura de todas as fontes
Sonar. O scanner inclui tambem `server.js`, `services/`, `scripts/`,
`DataBase/` e demais fontes declaradas. Nenhuma porcentagem local substitui
uma analise remota atual. Uma analise incompleta ou Quality Gate diferente de
OK continua bloqueando a homologacao.

Os testes de integracao utilizam D1 local descartavel, Gemini, Turnstile e
Mercado Pago simulados, sem credenciais reais, cobrancas ou deploy.
