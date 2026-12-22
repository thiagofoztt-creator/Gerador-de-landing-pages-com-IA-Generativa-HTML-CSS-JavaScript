import test from "node:test";
import assert from "node:assert/strict";
import { isJsonContentType, readJsonBody } from "./json-body.js";

function request(body, headers = {}) {
  return new Request("https://app.example/api/auth/login", {
    method: "POST", body, headers, duplex: "half"
  });
}

test("tipo JSON aceita parametros e rejeita tipos parecidos", () => {
  for (const type of ["application/json", "Application/JSON; charset=utf-8"]) {
    assert.equal(isJsonContentType(request("{}", { "Content-Type": type })), true);
  }
  for (const type of ["text/application/json", "application/jsonp", "text/plain", ""]) {
    assert.equal(isJsonContentType(request("{}", { "Content-Type": type })), false);
  }
});

test("limite de corpo conta bytes UTF-8 mesmo sem Content-Length", async () => {
  const body = JSON.stringify({ name: "🔐".repeat(1100) });
  assert.ok(body.length < 4096);
  assert.ok(Buffer.byteLength(body) > 4096);
  await assert.rejects(readJsonBody(request(body)), { status: 413 });
  assert.deepEqual(await readJsonBody(request('{"name":"João"}')), { name: "João" });
});

test("leitura para e cancela o stream assim que excede o limite", async () => {
  let canceled = false;
  let pulls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(2048));
    },
    cancel() { canceled = true; }
  }, { highWaterMark: 0 });
  await assert.rejects(readJsonBody(request(stream)), { status: 413 });
  assert.equal(canceled, true);
  assert.equal(pulls, 3);
});

test("valida Content-Length antes da leitura e tambem limita o corpo real", async () => {
  for (const length of ["4097", "invalido", "-1"]) {
    await assert.rejects(readJsonBody(request("{}", { "Content-Length": length })), { status: 413 });
  }
  await assert.rejects(readJsonBody(request(" ".repeat(4097), { "Content-Length": "2" })), { status: 413 });
});

test("decodifica caracteres UTF-8 divididos entre chunks", async () => {
  const bytes = new TextEncoder().encode('{"name":"João 🔐"}');
  const stream = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }
  });
  assert.deepEqual(await readJsonBody(request(stream)), { name: "João 🔐" });
});

test("corpo ausente, UTF-8 invalido, JSON malformado ou falha de leitura resultam em 400", async () => {
  for (const body of [null, "{", Uint8Array.of(0xff)]) {
    await assert.rejects(readJsonBody(request(body)), { status: 400 });
  }
  const stream = new ReadableStream({
    start(controller) { controller.error(new Error("falha de leitura")); }
  });
  await assert.rejects(readJsonBody(request(stream)), { status: 400 });
});
