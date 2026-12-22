# 🚀 Gerador de Landing Pages com IA

**Aplicação web para criação automática de landing pages profissionais utilizando Google Gemini e Cloudflare Workers.**

Projeto Full Stack desenvolvido para transformar descrições em linguagem natural em páginas HTML e CSS, com geração por inteligência artificial, prévia visual no navegador e mecanismos de segurança para controlar o consumo da API.

## Desenvolvimento — Versão 2.0

Nova interface do Gerador de Sites com IA.

- Interface escura com identidade roxa, tipografia local e navegação responsiva.
- Gemini como IA principal.
- GPT planejado como segunda opção.
- Editor visual para personalizar textos e cores, com exportação em HTML.
- Exemplos de descrição, contador de caracteres e download direto da página gerada.
- Ambiente de testes separado da produção.
### 🌐 Demonstração online

**[Acessar o Gerador de Landing Pages com IA](https://gerador.solucoesdigitaisdev.com.br/)**

## 📌 Sobre o Projeto

O Gerador de Landing Pages com IA permite que usuários descrevam um site desejado e recebam uma interface gerada automaticamente.

A aplicação utiliza o modelo **Google Gemini 2.5 Flash**, integrado a um backend serverless hospedado no **Cloudflare Workers**.

O projeto contempla geração de interfaces, validação de entradas, proteção contra automações, limitação de requisições e persistência de cotas diárias.

Os pacotes de créditos são compras únicas: Inicial (R$ 30,00/10 créditos), Profissional (R$ 60,00/40) e Agência (R$ 160,00/100). Os créditos expiram 30 dias após a aprovação. O checkout está desativado; os testes locais simulam respostas do Mercado Pago e não confirmam Pix/QR Code, cartão ou parcelamento no sandbox. Quando habilitada, a confirmação depende de webhook assinado e consulta à API, nunca do redirecionamento do navegador.

## ✨ Funcionalidades

- ✅ Geração automática de landing pages com inteligência artificial.
- ✅ Criação de HTML5 e CSS3 a partir de descrições em português.
- ✅ Geração de layouts modernos e responsivos.
- ✅ Prévia visual das páginas geradas.
- ✅ Integração com Google Gemini 2.5 Flash.
- ✅ Proteção com Cloudflare Turnstile.
- ✅ Rate Limiting configurado para 20 requisições por minuto.
- ✅ Cota diária global de 50 reservas de geração.
- ✅ Armazenamento persistente com Durable Objects e SQLite.
- ✅ Validação de entradas e tratamento de erros HTTP.
- ✅ Proteção das chaves de API por meio de segredos do Cloudflare.
- ✅ Deploy integrado ao GitHub.

## 🛠️ Tecnologias Utilizadas

### Frontend

- HTML5
- CSS3
- JavaScript Vanilla
- Fetch API
- iframe com sandbox

### Backend e Infraestrutura

- Cloudflare Workers
- Cloudflare Workers Static Assets
- Cloudflare Wrangler
- Cloudflare Durable Objects
- SQLite Storage
- Cloudflare Rate Limiting
- Cloudflare Turnstile

### Inteligência Artificial

- Google Gemini API
- Gemini 2.5 Flash
- Engenharia de prompts
- Geração de código com IA

### Desenvolvimento

- Git
- GitHub
- APIs REST
- JavaScript assíncrono
- Arquitetura serverless

## 🏗️ Arquitetura do Sistema

O projeto utiliza frontend estático integrado a um backend serverless.

```text
            USUÁRIO
               |
               v
       FRONTEND HTML/CSS/JS
               |
               v
       CLOUDFLARE WORKER
               |
      +--------+---------+
      |                  |
      v                  v
  TURNSTILE         RATE LIMITING
      |                  |
      +--------+---------+
               |
               v
         DURABLE OBJECT
         COTA DIÁRIA
               |
               v
        GOOGLE GEMINI API
               |
               v
          HTML + CSS
               |
               v
        PREVIEW NO SITE
```

### Fluxo de funcionamento

1. O usuário informa uma descrição da página desejada.
2. O frontend valida o tamanho da descrição e obtém o token do Turnstile.
3. A solicitação é enviada ao endpoint `/gerar`.
4. O Cloudflare Worker valida a entrada e consulta o controle de requisições.
5. O backend verifica o token Turnstile.
6. O Durable Object reserva uma unidade da cota diária.
7. O Worker envia o prompt ao Gemini.
8. O HTML/CSS retornado é validado e a reserva é confirmada antes da resposta.
9. O resultado é exibido em uma prévia visual isolada. Em falhas anteriores à confirmação, o Worker solicita o cancelamento da reserva.

## 🤖 Configuração da Inteligência Artificial

Modelo utilizado:

```text
gemini-2.5-flash
```

Parâmetros configurados:

```javascript
generationConfig: {
  temperature: 0.6,
  maxOutputTokens: 16384,
  thinkingConfig: {
    thinkingBudget: 0
  }
}
```

O prompt orienta o modelo a produzir páginas com:

- Cabeçalho e navegação.
- Seção principal com chamada para ação.
- Cards de serviços ou funcionalidades.
- Conteúdo estruturado.
- Identidade visual consistente.
- Rodapé.
- Design responsivo.
- HTML semântico e CSS incorporado.

O código gerado não deve depender de JavaScript ou recursos externos.

A conclusão e a qualidade de cada geração dependem da resposta do modelo e das validações aplicadas.

## 🔒 Segurança e Controle de Consumo

### Cloudflare Turnstile

O frontend obtém um token de verificação que é validado no backend por meio do serviço Siteverify.

A validação verifica o resultado do desafio e o hostname associado ao token.

### Rate Limiting

O Cloudflare Rate Limiting está configurado com:

```text
Limite: 20 requisições
Período: 60 segundos
```

Esse mecanismo ajuda a reduzir o abuso da API, mas não representa uma cota global rigorosa entre todas as regiões da Cloudflare.

### Cota diária global

O projeto utiliza Durable Objects com armazenamento SQLite para controlar o total diário de reservas.

```text
Limite diário: 50 reservas
Contador compartilhado: gerador-global
Reinício: novo dia em UTC
```

Cada reserva ocupa uma unidade enquanto a geração está em andamento. A reserva é confirmada somente após o retorno de HTML válido; em falhas anteriores à confirmação, o Worker tenta cancelá-la e devolver a unidade. Falhas no cancelamento são registradas para diagnóstico.

### Autenticação e orçamento de CPU

As senhas usam PBKDF2-SHA256 com 600.000 iterações. Quando o Web Crypto rejeita esse custo por seu limite de iterações, o módulo usa `@noble/hashes`, preservando os hashes e as 600.000 iterações. O código do [Workerd define um limite padrão de 100.000 iterações para PBKDF2 nativo](https://github.com/cloudflare/workerd/blob/main/src/workerd/io/limit-enforcer.h); a [biblioteca documenta sua implementação PBKDF2](https://github.com/paulmillr/noble-hashes#pbkdf2).

O fallback levou aproximadamente 2–4 segundos por derivação na medição local desta revisão; esse tempo varia com o ambiente e não é uma medição de produção. Ele exige orçamento de CPU compatível: o limite de [10 ms por requisição do Workers Free](https://developers.cloudflare.com/workers/platform/limits/) não comporta esse processamento. Antes de habilitar cadastro ou login no ambiente remoto, valide o orçamento e a latência no ambiente de homologação.

### Proteção das credenciais

As credenciais da API Gemini e do Turnstile são armazenadas como segredos privados no ambiente de execução do Cloudflare.

As chaves não precisam estar presentes no código público do GitHub.

### Outras proteções

- Validação de descrições entre 5 e 500 caracteres.
- Restrição do tamanho das solicitações.
- Tratamento de erros HTTP.
- Controle de ativação por variável de ambiente.
- Prévia de HTML gerado em iframe com sandbox.

Essas medidas reduzem riscos, mas não substituem auditoria contínua de segurança.

## 📂 Estrutura do Projeto

```text
Gerador-de-landing-pages-com-IA/
│
├── public/
│   ├── index.html
│   ├── style.css
│   └── js/
│       └── script.js
│
├── worker/
│   └── index.js
│
├── wrangler.jsonc
├── wrangler.local.jsonc
├── package.json
├── package-lock.json
├── server.js
├── .gitignore
└── README.md
```

**Principais componentes:**

- `public/index.html`: interface principal.
- `public/style.css`: identidade visual e responsividade.
- `public/js/script.js`: interação com usuário, Turnstile e prévia.
- `worker/index.js`: API Gemini, validações, limites e cota diária.
- `wrangler.jsonc`: configuração de implantação do Cloudflare.
- `wrangler.local.jsonc`: Worker local isolado, com assets, D1, rate limits e Durable Object.
- `server.js`: servidor Express para desenvolvimento local, com arquivos de `public/`, catálogo de planos e geração protegida por Turnstile.

A implantação Cloudflare usa o Worker. Autenticação, projetos em D1 e cota em Durable Object pertencem a esse runtime.

## 💻 Desenvolvimento local

Use Node.js 24 ou superior e npm. Instale as versões registradas no `package-lock.json`:

```bash
npm ci --ignore-scripts
```

O `package-lock.json` inclui as dependências de teste. A exportação usa Archiver 8; o `overrides` de `readdir-glob` fixa `minimatch` 11.0.12 para corrigir vulnerabilidades da versão transitiva anterior. O módulo legado `DataBase/database.js` usa a API síncrona `DatabaseSync` de `node:sqlite`, sem instalar o pacote nativo externo `sqlite3`; isso não altera o armazenamento D1 do Worker.

Para abrir a interface e o servidor Express local:

```bash
npm start
```

Acesse `http://localhost:3000` (ou a porta definida em `PORT`). O Express atende `public/` e `/api/plans`. Autenticação e projetos em D1 retornam indisponibilidade nesse servidor; a cota diária em Durable Object é exercitada pelo Worker.

A geração local exige `ENABLE_GENERATION=true` e `GEMINI_API_KEY` no ambiente ou no `.env` da raiz. Com `TURNSTILE_TEST_MODE=true`, o localhost usa as chaves oficiais de teste do Turnstile. Para usar um widget real fora desse modo, configure `TURNSTILE_SECRET_KEY` e a sitekey pública correspondente. Uma geração manual com chave Gemini real usa a API Gemini. Reinicie o servidor após editar o `.env`; a porta definida em `PORT` será preservada.

Para desenvolver autenticação, projetos D1 e cota diária no runtime Worker, prepare o banco local e inicie o Wrangler:

```bash
npm run db:local
npm run dev
```

Esses scripts usam `wrangler.local.jsonc` e `--local`. O banco `gerador-local-db` tem identificador fictício e recebe apenas as migrações de `migrations/local/`; o estado fica em `.wrangler/`. A configuração inclui `DB`, `ASSETS`, `LIMITE_GERACAO`, `AUTH_RATE_LIMIT` e `COTA_DIARIA`. Ela não usa os identificadores de D1 de homologação ou produção presentes na configuração de implantação.

A geração está habilitada na configuração local; o cadastro permanece desativado. Coloque a chave Gemini em `GEMINI_API_KEY` no `.dev.vars` da raiz para usar o Worker local. Use `.dev.vars.example` como referência; `.env.example` corresponde ao Express. Os arquivos de valores locais são ignorados pelo Git. A suíte automatizada usa seu próprio banco e simulações.

No localhost, o widget usa a sitekey oficial de teste do Turnstile. O backend só usa a secret correspondente quando `TURNSTILE_TEST_MODE=true` e o hostname é exatamente `localhost`, `127.0.0.1` ou `::1`; a validação continua passando pelo Siteverify. Essa flag já está na configuração local do Wrangler e nos arquivos de exemplo. Em domínios remotos, permanecem a chave real e as verificações de hostname/action. As chaves de teste e o contrato de resposta estão descritos na [documentação oficial do Cloudflare](https://developers.cloudflare.com/turnstile/troubleshooting/testing/).

Se abrir o HTML em um servidor estático, como a porta 5000, ele não fornecerá `/gerar`. Use `npm start` na porta 3000 ou `npm run dev` na porta 8787 para acessar a interface junto da API.

As chaves ficam na raiz do projeto: `.env` para `npm start` e `.dev.vars` para `npm run dev`. A Secret Key do widget Cloudflare Turnstile pertence a `TURNSTILE_SECRET_KEY`; a chave do Google AI Studio pertence a `GEMINI_API_KEY`. A sitekey pública fica no widget em `public/index.html` e `public/cadastro-teste.html`. O campo `assets.run_worker_first` do Wrangler aceita rotas, como `/gerar` e `/api/*`.

## 🔌 API de Geração

### Endpoint

```http
POST /gerar
Content-Type: application/json
```

### Exemplo de solicitação

```json
{
  "descricao": "Crie uma landing page moderna para uma empresa de tecnologia",
  "turnstileToken": "TOKEN_VALIDO"
}
```

### Exemplo de resposta

```json
{
  "codigo": "<!DOCTYPE html><html>...</html>"
}
```

A resposta inclui o HTML gerado, com os estilos CSS incorporados.

### Tratamento de erros

| HTTP | Significado |
|---|---|
| 400 | Descrição ou JSON inválido |
| 403 | Verificação Turnstile inválida |
| 413 | Solicitação muito grande |
| 429 | Limite de requisições ou cota atingido |
| 502 | Falha na geração ou validação da resposta |
| 503 | Geração desativada ou configuração indisponível |

## ☁️ Implantação no Cloudflare

O projeto está conectado ao GitHub e utiliza Wrangler para publicar o Worker e os arquivos estáticos.

Para publicar na sua conta Cloudflare, autorize o Wrangler uma vez e execute a implantação:

```bash
npm run cloudflare:login
npm run deploy:check
npm run deploy
```

O script `scripts/deploy.mjs` lê apenas `GEMINI_API_KEY` e `TURNSTILE_SECRET_KEY` dos arquivos privados da raiz (prioridade para `.dev.vars`, depois variáveis do processo). Ele envia as duas como secrets criptografados junto do código e remove o arquivo temporário após a execução. As demais variáveis locais, inclusive o modo de teste, não são enviadas como secrets. A Secret Key real precisa corresponder à sitekey pública do widget e permitir o hostname publicado no Turnstile.

O `wrangler.jsonc` de produção habilita a geração, desliga o modo de teste e mantém checkout e cadastro desligados por padrão. O checkout requer D1 de produção isolado, credenciais privadas do Mercado Pago e orçamento de CPU Worker compatível com PBKDF2. O ambiente Wrangler nomeado `preview` usa o banco de homologação separado. A publicação inclui os assets de `public/`, os rate limits e o Durable Object SQLite de cota diária.

### Ativar pagamentos (configuração manual necessária)

O checkout permanece desabilitado até que a infraestrutura de produção seja provisionada e validada. Não use o banco de homologação para guardar pedidos reais.

Os nomes dos secrets, a politica de processamento e as etapas pendentes estao
em [Homologacao comercial](docs/homologacao-comercial.md). Esta preparacao nao
habilita cobrancas nem confirma a disponibilidade do Pix, QR Code ou cartao no
sandbox.

1. A D1 isolada `thiagoia-pagamentos-prod` está vinculada como `DB` em `wrangler.jsonc`; ela não reutiliza `thiagoia-hml` ou `thiagoia-dev`.
2. Aplique e confira o esquema dedicado de produção: `npx wrangler d1 migrations apply DB --remote --config wrangler.jsonc`. As migrations ficam em `migrations/production/`.
3. Configure como secrets de produção, sem colocá-los no Git ou em arquivos públicos:
   - `MP_ACCESS_TOKEN`: Access Token da aplicação Mercado Pago.
   - `MP_WEBHOOK_SECRET`: assinatura secreta de Webhooks da mesma aplicação.
   Use `npx wrangler secret put MP_ACCESS_TOKEN` e `npx wrangler secret put MP_WEBHOOK_SECRET`.
4. No Mercado Pago, configure a conta vendedora e o evento de pagamento para `https://SEU_DOMINIO/api/billing/webhook`. Configure os meios de pagamento na conta; a disponibilidade de Pix, QR Code, cartão e parcelamento depende do provedor e deve ser validada no sandbox antes da ativação.
5. Valide primeiro com credenciais de teste e webhook de teste, sem assumir sucesso a partir de respostas simuladas. Só após aprovação formal, migre para credenciais de produção, altere `ENABLE_CHECKOUT` para `"true"` em `wrangler.jsonc` e publique. A geração passará a exigir sessão e um crédito válido; o cadastro também será habilitado.

O comprador precisa de conta Thiago IA para vincular o pacote. O sistema só libera créditos após consultar o pagamento aprovado na API do Mercado Pago e conferir assinatura, referência, valor e moeda. A tela de retorno não aprova pagamentos. Os meios de pagamento são inseridos exclusivamente no checkout hospedado pelo Mercado Pago; opções efetivas e parcelamento devem ser confirmados no ambiente de testes. A chave Pix é configurada na conta Mercado Pago, não no código-fonte.

Para uma implantação própria, é necessário configurar os bindings definidos no `wrangler.jsonc` e cadastrar os seguintes valores no ambiente de Runtime:

```text
GEMINI_API_KEY
TURNSTILE_SECRET_KEY
ENABLE_GENERATION
```

Para suspender o serviço, defina `ENABLE_GENERATION=false` na configuração de produção e publique novamente.

**Nunca publique as chaves privadas no repositório.**

## 🧪 Testes e Validação

Execute a verificação de sintaxe, os testes unitários e a integração com Worker/D1 local:

```bash
npm test
```

Para executar etapas separadas ou medir cobertura:

```bash
npm run check
npm run test:unit
npm run test:integration
npm run test:coverage
```

Os testes unitários usam `node:test`; a integração usa Vitest com o plugin Cloudflare e o banco descartável definido em `tests/wrangler.d1-test.jsonc`. As suítes cobrem serviços Gemini, servidor Express, autenticação e sessões, isolamento de projetos, planos, cotas, rotas HTTP e comportamento da interface. Chamadas Gemini/Turnstile são simuladas nos testes automatizados.

`npm run test:coverage` gera `coverage/lcov.info` para os arquivos de Worker e interface incluídos em `vitest.config.mjs` e exige pelo menos 90% de cobertura de linhas nesse escopo. Esse relatório não mede a cobertura dos serviços Node/Express executados por `node:test`.

O CI instala as dependências com `npm ci --ignore-scripts`, executa `npm test`, gera LCOV e aguarda o Quality Gate do SonarQube Cloud. A configuracao e as limitacoes estao em [SonarQube e cobertura](docs/sonar-coverage-ci.md).

Esses testes locais não confirmam uma implantação remota. Responsividade em dispositivos reais, os bindings remotos e o orçamento de CPU da autenticação precisam de validação em homologação.

## 📈 Melhorias Futuras

- Histórico das páginas geradas.
- Exportação de HTML e CSS.
- Download do projeto completo.
- Biblioteca de templates.
- Temas e paletas personalizáveis.
- Ajustes de layout após a geração.
- Indicadores de utilização da API.
- Ampliação dos testes de frontend/backend e fluxos completos em navegador.
- Melhorias de acessibilidade.
- Validação automatizada de HTML/CSS.

## 👨‍💻 Autor

**Thiago de Almeida Teles**

Projeto desenvolvido para demonstrar conhecimentos em desenvolvimento web, APIs REST, arquitetura serverless, segurança e Inteligência Artificial Generativa.

**Links:**

- [GitHub](https://github.com/thiagofoztt-creator)
- [LinkedIn](https://www.linkedin.com/in/thiago-de-almeida-teles-9924a13a5)
- [CSS Gerador com IA](https://thiagofoztt-creator.github.io/CSS-Gerador-com-IA/)

---

**Gerador de Landing Pages com IA — Transformando descrições em interfaces web com inteligência artificial.**
