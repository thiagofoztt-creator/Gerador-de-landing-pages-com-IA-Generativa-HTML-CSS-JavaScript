
import test from "node:test";
import assert from "node:assert/strict";
import {
  hashPassword,
  verifyPassword
} from "./password.js";

test("Senha correta deve ser aceita", async () => {
  const senha = "ThiagoIA-Teste-2026!";
  const resultado = await hashPassword(senha);

  assert.equal(
    await verifyPassword(senha, resultado.password_hash),
    true
  );
});

test("Senha incorreta deve ser rejeitada", async () => {
  const resultado = await hashPassword("SenhaCorreta123!");

  assert.equal(
    await verifyPassword("SenhaErrada123!", resultado.password_hash),
    false
  );
});

test("Hashes devem utilizar salts diferentes", async () => {
  const senha = "ThiagoIA-Teste-2026!";

  const primeiro = await hashPassword(senha);
  const segundo = await hashPassword(senha);

  assert.notEqual(
    primeiro.password_hash,
    segundo.password_hash
  );
});

test("Hash inválido deve ser rejeitado", async () => {
  assert.equal(
    await verifyPassword("SenhaQualquer123!", "hash-invalido"),
    false
  );
});

test("Senha curta deve ser rejeitada", async () => {
  await assert.rejects(
    hashPassword("123456"),
    /Senha fora dos limites permitidos/
  );
});

test("limite nativo do Workers mantem PBKDF2 600000 e compatibilidade com hashes existentes", async (t) => {
  const senha = "Senha-Compatível-🔐-2026!";
  const existing = await hashPassword(senha);
  const start = performance.now();
  const mock = t.mock.method(crypto.subtle, "deriveBits", async () => {
    throw new DOMException(
      "Pbkdf2 failed: iteration counts above 100000 are not supported (requested 600000).",
      "NotSupportedError"
    );
  });
  assert.equal(await verifyPassword(senha, existing.password_hash), true);
  assert.equal(await verifyPassword("SenhaIncorreta2026!", existing.password_hash), false);
  const fallback = await hashPassword(senha);
  assert.match(fallback.password_hash, /^PBKDF2-SHA256\$600000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  mock.mock.restore();
  assert.equal(await verifyPassword(senha, fallback.password_hash), true);
  t.diagnostic(`Tres derivacoes em fallback: ${Math.round(performance.now() - start)} ms.`);
});

test("falhas nativas diferentes do limite de iteracoes nao sao mascaradas", async (t) => {
  t.mock.method(crypto.subtle, "deriveBits", async () => {
    throw new DOMException("Algoritmo indisponivel.", "NotSupportedError");
  });
  await assert.rejects(hashPassword("SenhaSegura2026!"), { name: "NotSupportedError" });
});
