export const templates = {

apple: {
nome: "Apple",
estilo: `       Minimalista
      Muito espaço em branco
      Tipografia premium
      Fundo claro
    `
},

stripe: {
nome: "Stripe",
estilo: `       Gradientes modernos
      SaaS
      Startup
      Cards sofisticados
    `
},

shopify: {
nome: "Shopify",
estilo: `       Ecommerce
      Produtos destacados
      CTA forte
      Conversão alta
    `
}

};

export function obterTemplate(
nome = "stripe"
) {

return (
templates[nome] ||
templates.stripe
);

}
