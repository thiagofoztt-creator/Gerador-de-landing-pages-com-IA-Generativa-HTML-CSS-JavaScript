import { afterEach, describe, expect, it, vi } from "vitest";
import { hashPassword, verifyPassword } from "../worker/auth/password.js";

afterEach(() => vi.restoreAllMocks());

describe("Compatibilidade do PBKDF2 com o limite do Worker de producao", () => {
  it("valida hash nativo usando fallback sem alterar algoritmo nem iteracoes", async () => {
    const password = "Senha-Segura-Compativel-2026!";
    const native = await hashPassword(password);
    vi.spyOn(crypto.subtle, "deriveBits").mockRejectedValue(new DOMException(
      "Pbkdf2 failed: iteration counts above 100000 are not supported (requested 600000).",
      "NotSupportedError"
    ));
    expect(await verifyPassword(password, native.password_hash)).toBe(true);
    const fallback = await hashPassword(password);
    expect(fallback.password_hash).toMatch(/^PBKDF2-SHA256\$600000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    vi.restoreAllMocks();
    expect(await verifyPassword(password, fallback.password_hash)).toBe(true);
  }, 20000);
});
