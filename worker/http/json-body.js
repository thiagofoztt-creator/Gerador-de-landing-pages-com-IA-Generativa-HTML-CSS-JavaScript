export class JsonBodyError extends Error {
  constructor(status) {
    super("Corpo JSON inválido.");
    this.status = status;
  }
}

export function isJsonContentType(request) {
  return (request.headers.get("content-type") || "")
    .split(";", 1)[0].trim().toLowerCase() === "application/json";
}

// Limita bytes durante a leitura, inclusive quando Content-Length esta ausente.
export async function readJsonBody(request, maxBytes = 4096) {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new JsonBodyError(413);
  }
  if (!request.body) throw new JsonBodyError(400);

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch { /* O limite ja foi atingido. */ }
        throw new JsonBodyError(413);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof JsonBodyError) throw error;
    throw new JsonBodyError(400);
  } finally {
    reader.releaseLock();
  }
}
