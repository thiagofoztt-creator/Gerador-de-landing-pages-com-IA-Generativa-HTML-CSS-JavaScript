# Catalogo de creditos avulsos

Este catalogo descreve os valores atualmente mantidos no codigo local. Sao
compras unicas, nao assinaturas; cada credito permite uma geracao e vence 30
dias apos a aprovacao do pagamento.

| Pacote | Valor atual no codigo | Creditos |
| --- | ---: | ---: |
| Inicial | R$ 30,00 | 10 |
| Profissional | R$ 60,00 | 40 |
| Agencia | R$ 160,00 | 100 |

A fonte de verdade e `worker/billing/plans.js`. A pagina de pacotes consulta
`GET /api/plans`; o Worker calcula preco e creditos a partir do catalogo e
ignora valores monetarios enviados pelo navegador. Nao alterar os valores sem
aprovacao comercial.

O checkout e mantido desativado na configuracao atual. A disponibilidade de
Pix, QR Code, cartao e parcelamento depende da configuracao e dos testes
autorizados no ambiente Mercado Pago de homologacao; os testes automatizados
locais simulam as respostas e nao confirmam a disponibilidade do sandbox.

Antes de qualquer ativacao comercial, revisar [o procedimento de
homologacao](homologacao-comercial.md), a politica de estorno e as pendencias
operacionais. Nenhuma migration de producao deve ser executada sem autorizacao.
