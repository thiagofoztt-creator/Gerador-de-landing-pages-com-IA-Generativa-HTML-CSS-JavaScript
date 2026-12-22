# Homologacao comercial

## Estado e segurancas

- Checkout permanece desligado (`ENABLE_CHECKOUT=false`) em producao, preview
  e configuracao local.
- Nenhum teste automatizado usa credenciais reais ou cria cobrancas: as chamadas
  do Mercado Pago sao simuladas.
- Nao executar migrations remotas nesta preparacao. A D1 `thiagoia-hml`
  permanece separada da D1 de producao `thiagoia-pagamentos-prod`.
- Os valores atuais no catalogo local sao compras unicas: Inicial R$ 30,00/10
  creditos, Profissional R$ 60,00/40 creditos e Agencia R$ 160,00/100 creditos.
  Cada compra aprovada concede creditos com validade de 30 dias. Mudancas de
  preco requerem aprovacao comercial.

## Variaveis e secrets

Configure apenas no ambiente apropriado, usando os mecanismos de secrets da
Cloudflare/Wrangler. Nunca grave valores em Git, HTML, logs ou relatorios.

| Nome | Uso |
| --- | --- |
| `ENABLE_CHECKOUT` | Variavel de ambiente; deve continuar `false` ate aprovacao formal. |
| `MP_ACCESS_TOKEN` | Secret necessario para criar checkout, consultar pagamentos e reconciliar. Use credencial de teste somente na homologacao. |
| `MP_WEBHOOK_SECRET` | Secret para validar a assinatura dos webhooks da aplicacao Mercado Pago. |
| `MP_SELLER_ID` | Identificador da conta vendedora exigido pelo recurso de consulta de chargeback. |
| `ENABLE_BILLING_RECONCILIATION` | Variavel de ambiente; manter `false` ate a operacao administrativa estar aprovada. |
| `BILLING_RECONCILIATION_SECRET` | Secret Bearer para `POST /api/billing/reconcile`; configurar somente se a reconciliacao for aprovada. |
| `TURNSTILE_SECRET_KEY` | Secret de verificacao Turnstile da aplicacao. |
| `GEMINI_API_KEY` | Secret de acesso ao servico de geracao; nao e usado por testes de pagamento. |
| `GEMINI_INPUT_USD_PER_MILLION` | Variavel opcional para estimativa de tokens de entrada; usar a tarifa oficial vigente para cada modelo. |
| `GEMINI_OUTPUT_USD_PER_MILLION` | Variavel opcional para estimativa de tokens de saida; usar a tarifa oficial vigente para cada modelo. |

`.dev.vars.example` lista nomes sem valores. A configuracao de deploy requer
`GEMINI_API_KEY` e `TURNSTILE_SECRET_KEY`; os secrets de pagamento nao devem
ser adicionados enquanto checkout permanecer desligado.

## Catalogo, conta e processamento

- `GET /api/plans` fornece o catalogo usado pela pagina; precos enviados pelo
  cliente nao determinam o valor do pedido.
- O pedido registra o preco, a quantidade de creditos e a validade do catalogo
  no momento da compra. A migration preenche pedidos antigos com validade de
  30 dias, preservando a regra comercial vigente.
- `GET /api/billing/account` (alias `GET /api/billing/history`) exige sessao e
  retorna somente saldo, pedidos e movimentacoes do usuario autenticado.
- `POST /api/billing/checkout` exige sessao, feature flag e secrets do
  provedor. Pagamentos sao confirmados pela API Mercado Pago apos validacao da
  assinatura do webhook; o retorno do navegador nao libera creditos.
- `POST /api/billing/webhook` recebe notificacoes de pagamento e contestacao.
  Eventos repetidos sao deduplicados; notificacoes antigas nao devem regredir
  o estado. Creditos nao consumidos sao revogados apos estorno final; creditos
  ja consumidos criam caso de revisao, sem cobranca automatica.
- `POST /api/billing/reconcile` e uma operacao administrativa autenticada pelo
  Bearer secret, desligada por padrao e limitada a dez pedidos por chamada.
  Executar somente por processo operacional autorizado.
- O Checkout Pro recebe URL de notificacao e URLs de retorno derivadas da origem
  da requisicao que criou o checkout. O ambiente preview nao herda a rota
  customizada de producao. Confirmar a URL workers.dev autorizada antes de
  configurar notificacoes no painel Mercado Pago.
- Casos de estorno parcial, mediacao e creditos consumidos ficam em
  `billing_review_cases`. Ainda nao existe painel nem endpoint para resolver
  esses casos; ate existir um processo administrativo aprovado, a fila e
  somente para revisao manual autorizada e nao pode disparar cobrancas.

## Migrations e verificacoes

As migrations `migrations/production/0001_billing_auth.sql`,
`migrations/production/0002_billing_lifecycle.sql` e
`migrations/production/0003_admin_console.sql` sao incrementais. A ultima cria
perfis administrativos sem provisionar nenhum administrador, catalogo editavel
com os valores atuais, ledger administrativo, logs append-only, auditoria,
telemetria de webhooks/Gemini e estado de bloqueio de contas. O ambiente local
usa `migrations/local/0001_local.sql` a `migrations/local/0004_admin_console.sql`;
as migrations de ciclo de vida e console sao verificadas quanto a paridade com
producao. A validacao local nao aplica SQL remoto.

Antes de qualquer aplicacao em homologacao, conferir com o operador Cloudflare
o banco selecionado, schema existente e historico de migrations; fazer backup
do HML e validar que o ambiente ativo e `preview`. A configuracao nao substitui
essa verificacao nem autoriza execucao remota.

Com autorizacao operacional, a migration de pagamentos pode ser aplicada
somente ao ambiente Wrangler `preview` (D1 `thiagoia-hml`), nunca ao ambiente
padrao de producao:

```powershell
npx wrangler d1 migrations apply DB --remote --config wrangler.jsonc --env preview
```

Esse comando e documentacao para a etapa futura; nao foi executado nesta tarefa.

### Comandos de homologacao (preparados, nao executados)

Antes de qualquer uso, conferir duas vezes o nome e identificador do binding
`DB`; nunca remover `--env preview`. As consultas abaixo sao somente para
homologacao e nao foram executadas:

```powershell
npx wrangler d1 migrations list DB --remote --config wrangler.jsonc --env preview
npx wrangler d1 execute DB --remote --config wrangler.jsonc --env preview --command "SELECT (SELECT COUNT(*) FROM user_credentials c LEFT JOIN users u ON u.id = c.user_id WHERE u.id IS NULL) AS orphan_credentials, (SELECT COUNT(*) FROM admin_roles r LEFT JOIN users u ON u.id = r.user_id WHERE u.id IS NULL) AS orphan_roles, (SELECT COUNT(*) FROM payment_orders p LEFT JOIN users u ON u.id = p.user_id WHERE u.id IS NULL) AS orphan_orders, (SELECT COUNT(*) FROM user_credits c LEFT JOIN users u ON u.id = c.user_id WHERE u.id IS NULL) AS orphan_user_credits, (SELECT COUNT(*) FROM admin_credits c LEFT JOIN users u ON u.id = c.user_id WHERE u.id IS NULL) AS orphan_admin_credits;"
npx wrangler d1 execute DB --remote --config wrangler.jsonc --env preview --command "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name;"
```

O runtime D1 pode recusar comandos `PRAGMA` com `SQLITE_AUTH`; prefira consultas
SQL de leitura como a verificação de órfãos acima.

Para teste local isolado, `npm run db:local` usa `migrations/local` e o binding
de `wrangler.local.jsonc`; `npm test` executa verificacoes automatizadas de
migrations e a suite D1 descartavel. Nao reutilizar o estado local para inferir
o conteudo de `thiagoia-hml`.

### Painel administrativo e autorizacao

- Interface: `/admin/` (executar com `npm run dev`, que usa o Worker e D1 local).
- Todos os dados e mutacoes passam pelas rotas `/api/admin/*`, autenticadas com
  cookie de sessao existente e papel carregado do D1 em cada requisicao.
- Papeis: `admin`, `billing`, `support` e `analyst`; cada endpoint aplica
  permissoes minimas. Mutacoes exigem `Origin` igual a origem do Worker e passam
  pelo rate limit `AUTH_RATE_LIMIT`. Somente `admin` possui a permissao
  `admin:manage`; clientes nao podem conceder papel nem elevar a propria sessao.
- O painel lista papeis existentes em `GET /api/admin/roles`. Um administrador
  pode atribuir/alterar o papel de uma conta ativa com
  `PUT /api/admin/users/:id/role` ou remove-lo com
  `DELETE /api/admin/users/:id/role`. Cada mudanca grava `admin_audit_log`.
  Alteracoes no proprio papel sao recusadas. Triggers D1 impedem rebaixar ou
  remover o ultimo administrador ativo, inclusive em atualizacoes concorrentes.
- O primeiro administrador deve ser autorizado pelo responsavel e atribuido
  manualmente apenas na D1 de homologacao, apos confirmar a identidade da conta.
  Nao inserir papel padrao nem credenciais fixas. Exemplo para operador:

```sql
SELECT id, email FROM users WHERE email = '<EMAIL_VERIFICADO_DO_ADMIN>';
INSERT INTO admin_roles (user_id, role)
SELECT id, 'admin' FROM users
WHERE email = '<EMAIL_VERIFICADO_DO_ADMIN>' AND account_status = 'active';
```

  Substituir o marcador por uma conta existente confirmada; executar somente
  apos aprovacao e selecao explicita de `thiagoia-hml`. A consulta nao deve ser
  copiada para o banco de producao como parte desta preparacao. O provisionamento
  e uma operacao do responsavel Cloudflare, nao uma rota HTTP; registrar o operador
  e a aprovacao no controle operacional do ambiente. A auditoria da aplicacao
  passa a registrar alteracoes feitas depois da primeira atribuicao.
- `POST /api/admin/credits/adjust` exige `userId`, delta inteiro nao zero e
  justificativa de 10 a 500 caracteres. Concessoes administrativas expiram em
  30 dias; retiradas sao limitadas aos creditos disponiveis. Cada ajuste cria
  ledger append-only e auditoria; nao cria pedido, pagamento ou cobranca.
- Resolucao de casos registra justificativa e operador, mas nao chama API de
  reembolso. Reembolso financeiro segue fora do painel e requer aprovacao
  humana. Ajustes de plano se aplicam somente a novas compras.
- A exportacao CSV neutraliza celulas que poderiam ser interpretadas como
  formulas. Os eventos de webhook guardam somente fingerprints de identificadores,
  topico, resultado e codigo HTTP; nao guardam payload, assinatura ou token.
- O painel nao cria contas nem define senhas. Cadastro continua no fluxo
  existente; nao ha provedor de convite/reset administrativo configurado.
- Custo Gemini e estimado apenas quando ambos os valores por milhao de tokens
  estiverem configurados com base nas tarifas oficiais atuais. Sem tarifas, o
  painel mostra tokens e chamadas e declara a estimativa indisponivel. O custo
  exibido nao e uma fatura do Google.

### Endpoints administrativos

| Metodo e rota | Uso / permissao |
| --- | --- |
| `GET /api/admin/me` | Sessao, perfil e permissoes |
| `GET /api/admin/dashboard` | Indicadores comerciais e de creditos |
| `GET /api/admin/users`, `GET /api/admin/users/:id` | Pesquisa e consulta de usuarios |
| `POST /api/admin/users/:id/status` | Bloqueio/desbloqueio, justificativa e revogacao de sessoes |
| `GET /api/admin/roles` | Consulta de papeis; apenas `admin:manage` |
| `PUT /api/admin/users/:id/role`, `DELETE /api/admin/users/:id/role` | Gerencia papel de conta existente; `admin:manage`, sem autoalteracao |
| `GET /api/admin/plans`, `PUT /api/admin/plans/:id` | Consulta e atualizacao de planos |
| `GET /api/admin/orders`, `GET /api/admin/payments` | Pedidos, status e pagamentos |
| `GET /api/admin/credits`, `POST /api/admin/credits/adjust` | Saldos e ajustes auditados |
| `GET /api/admin/reviews`, `POST /api/admin/reviews/:id/resolve` | Fila manual de estornos/contestacoes |
| `GET /api/admin/webhooks` | Entregas e falhas recentes, sem payload sensivel |
| `GET /api/admin/usage` | Chamadas e tokens Gemini; estimativa opcional |
| `GET /api/admin/audit` | Historico append-only, apenas papel autorizado |
| `GET /api/admin/export.csv?type=users\|orders\|credits\|audit` | Exportacoes sujeitas a permissao |
| `POST /api/admin/reconcile` | Reconciliacao sob papel e feature flag de homologacao |

O painel nao executa reembolso no Mercado Pago. O endpoint legado de
reconciliacao por Bearer permanece separado e desativado por flag; nao coloque
esse token em navegador ou pagina administrativa.

Para validar localmente:

```powershell
npm test
npm run test:coverage
npm run test:coverage:admin
npx playwright install chromium
npm run test:e2e
npm audit --omit=dev
```

Os testes de integracao usam D1 descartavel e simulam Mercado Pago, Turnstile e
Gemini. Eles exercitam assinatura, idempotencia, estados, revogacao, revisao,
isolamento por usuario, catalogo e protecao administrativa; nao demonstram que
Pix, QR Code ou cartao estao habilitados no sandbox.

### E2E local descartavel do painel

`wrangler.e2e.jsonc` usa somente D1 local `thiagoia-disposable-e2e`, flags de
checkout/reconciliacao desativadas, cadastro habilitado para criar dados
sinteticos e `TURNSTILE_TEST_MODE` restrito a loopback. `tests/e2e.vars` e
intencionalmente vazio. Nao use `--remote` nem troque o arquivo de configuracao:

```powershell
npx wrangler d1 migrations apply DB --local --config wrangler.e2e.jsonc --persist-to .cache/e2e-d1
npx wrangler d1 migrations list DB --local --config wrangler.e2e.jsonc --persist-to .cache/e2e-d1
npx wrangler d1 execute DB --local --config wrangler.e2e.jsonc --persist-to .cache/e2e-d1 --command "SELECT (SELECT COUNT(*) FROM user_credentials c LEFT JOIN users u ON u.id = c.user_id WHERE u.id IS NULL) AS orphan_credentials, (SELECT COUNT(*) FROM admin_roles r LEFT JOIN users u ON u.id = r.user_id WHERE u.id IS NULL) AS orphan_roles, (SELECT COUNT(*) FROM payment_orders p LEFT JOIN users u ON u.id = p.user_id WHERE u.id IS NULL) AS orphan_orders, (SELECT COUNT(*) FROM user_credits c LEFT JOIN users u ON u.id = c.user_id WHERE u.id IS NULL) AS orphan_user_credits, (SELECT COUNT(*) FROM admin_credits c LEFT JOIN users u ON u.id = c.user_id WHERE u.id IS NULL) AS orphan_admin_credits;"
npx wrangler dev --config wrangler.e2e.jsonc --local --persist-to .cache/e2e-d1 --env-file tests/e2e.vars --ip 127.0.0.1 --port 8790
```

O comando de migracao e execucao local nao toca `thiagoia-hml` nem producao.
`PRAGMA integrity_check` e recusado pelo runtime D1 (`SQLITE_AUTH`); use a lista
de migrations e as verificacoes SQL acima, sem tratar isso como substituto para
validacoes administrativas específicas da aplicação.
Descarte o diretorio `.cache/e2e-d1` somente depois de confirmar seu caminho; os
dados nele devem ser exclusivamente sinteticos. O login de teste usa o fluxo do
Worker e a D1 local; respostas simuladas no navegador nao substituem essa
verificacao.

`npm run test:e2e` executa Playwright em Chromium local, inicia um Worker
Wrangler e cria um diretorio D1 local exclusivo por execucao. O fluxo valida
cadastro, sessao, painel administrativo, RBAC, consulta e bloqueio de usuarios,
planos, ajustes de creditos, historico do cliente, auditoria, exportacao CSV e
logout. O papel inicial e aplicado somente como fixture sintetica na D1
descartavel; as operacoes do Worker e da interface continuam reais. Checkout e
reconciliacao ficam desligados. Nenhuma cobranca ou migracao remota e executada.
As resolucoes 1920x1080, 1366x768, 768x1024, 390x844 e 360x800 sao verificadas
no navegador; imagens, trace em falha e relatorio HTML ficam em
`test-results/` e `playwright-report/`. O script encerra Wrangler e remove
somente o diretorio D1 temporario criado para aquela execucao.

Antes de homologar com o provedor, a equipe deve provisionar a D1 de
homologacao, conferir seu identificador/bindings, aplicar a migration somente
nela, usar credenciais de teste autorizadas e validar webhooks de ponta a ponta.
Depois, verificar manualmente as modalidades de pagamento oferecidas pela
conta sandbox. A ativacao de producao exige aprovacao comercial e autorizacao
explicita separada para secrets, migrations e deploy.
