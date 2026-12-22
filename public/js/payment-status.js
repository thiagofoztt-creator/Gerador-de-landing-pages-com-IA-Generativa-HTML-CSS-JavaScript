(() => {
  const status = document.getElementById("payment-status");
  const credits = document.getElementById("payment-credits");
  const orderId = new URLSearchParams(window.location.search).get("order");
  if (!status || !credits) return;
  if (!orderId) {
    status.textContent = "Não encontramos o identificador do pedido. Entre na sua conta ou fale com o suporte.";
    return;
  }

  async function check() {
    const response = await fetch(`/api/billing/account?order=${encodeURIComponent(orderId)}`, {
      credentials: "same-origin",
      headers: { Accept: "application/json" }
    });
    const type = response.headers.get("content-type") || "";
    if (!type.toLowerCase().includes("application/json")) throw new Error("Resposta inesperada do servidor.");
    const data = await response.json();
    if (!response.ok) throw new Error(data?.erro || "Não foi possível consultar o pedido.");
    if (!data.order) throw new Error("Pedido não encontrado para esta conta.");

    if (data.order.status === "approved") {
      status.textContent = "Pagamento aprovado. Seus créditos já foram adicionados à conta.";
      credits.textContent = `Créditos disponíveis: ${data.creditsAvailable}. Os créditos deste pacote expiram em ${new Date(data.order.creditExpiresAt).toLocaleDateString("pt-BR")}.`;
      if (data.order.reviewRequired) {
        credits.textContent += " Há uma análise administrativa relacionada a este pedido.";
      }
      return true;
    }
    if (data.order.status === "rejected") {
      status.textContent = "Este pagamento não foi aprovado. Você pode tentar novamente na página de pacotes.";
      return true;
    }
    if (data.order.status === "cancelled") {
      status.textContent = "Este pagamento foi cancelado. Nenhum crédito foi liberado.";
      return true;
    }
    if (data.order.status === "refunded") {
      status.textContent = "O pagamento foi estornado. Créditos não utilizados foram revogados.";
      credits.textContent = data.order.reviewRequired
        ? "Há créditos utilizados neste pedido; o caso foi encaminhado para revisão administrativa."
        : "";
      return true;
    }
    if (data.order.status === "charged_back") {
      status.textContent = "O pagamento foi contestado. O caso está em revisão administrativa.";
      return true;
    }
    if (data.order.status === "in_mediation") {
      status.textContent = "O pagamento está em contestação no Mercado Pago. Aguarde a análise.";
      return false;
    }
    if (data.order.status === "partial_refund_review") {
      status.textContent = "Foi identificado um reembolso parcial. O pedido está em revisão administrativa.";
      return true;
    }
    if (data.order.status === "authorized") {
      status.textContent = "O pagamento foi autorizado e aguarda confirmação. Os créditos ainda não foram liberados.";
      return false;
    }
    status.textContent = "Pagamento ainda pendente. Se você pagou via Pix, aguarde a confirmação e atualize esta página.";
    return false;
  }

  (async () => {
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        if (await check()) return;
        if (attempt < 4) await new Promise(resolve => setTimeout(resolve, 3000));
      }
    } catch (error) {
      status.textContent = error.message || "Não foi possível consultar o pagamento.";
    }
  })();
})();
