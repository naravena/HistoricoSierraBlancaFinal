const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadScript() {
  const script = fs.readFileSync(path.join(__dirname, "Code.gs"), "utf8");
  const runtime = vm.createContext({
    Utilities: {
      base64DecodeWebSafe: value => {
        if (typeof value !== "string" || value.length % 4 !== 0) throw new Error("Base64 sin relleno");
        return Buffer.from(value, "base64url");
      },
      newBlob: bytes => ({ getDataAsString: () => Buffer.from(bytes).toString("utf8") }),
    },
  });
  vm.runInContext(script, runtime);
  return runtime;
}

function mail(period) {
  const text = "De: tufactura@informativo.repsolluzygas.com\n" +
    "Persona de Prueba, este es el resumen de tu factura\n" + period +
    "\nTotal a pagar 90,00 €\nEn este periodo: *300,00 kWh*";
  return {
    payload: {
      mimeType: "multipart/alternative",
      headers: [{ name: "From", value: "Remitente <reenviador@example.com>" }],
      parts: [{ mimeType: "text/plain", body: { data: Buffer.from(text).toString("base64url") } }],
    },
  };
}

const config = { TITULAR: "Persona de Prueba", REMITENTE: "reenviador@example.com" };

test("usa los días facturados al calcular la fecha inclusiva para la API", () => {
  const script = loadScript();
  const exclusive = script.leerFactura(mail("Del 10/03/2026 al 09/04/2026 - *30 días*"), config);
  const inclusive = script.leerFactura(mail("Del 10/03/2026 al 09/04/2026 - 31 días"), config);
  assert.equal(exclusive.hasta, "2026-04-08");
  assert.equal(inclusive.hasta, "2026-04-09");
  assert.equal(exclusive.kWh, 30000);
  assert.equal(exclusive.cents, 9000);
  assert.throws(() => script.leerFactura(mail("Del 10/03/2026 al 09/04/2026 - 32 días"), config),
    /no coinciden/);
});

test("reserva la diferencia y conserva todos los céntimos", () => {
  const script = loadScript();
  const reparto = script.calcularReparto({ kWh: 30000, cents: 9000 }, { a: 70, b: 130 });
  assert.equal(reparto.restante, 10000);
  assert.deepEqual(Array.from(reparto.cents), [2100, 3900, 3000]);
  const rounding = script.calcularReparto({ kWh: 300, cents: 100 }, { a: 1, b: 1 });
  assert.equal(rounding.cents.reduce((total, cents) => total + cents, 0), 100);
});

test("marca el exceso y rechaza datos ausentes de una planta", () => {
  const script = loadScript();
  const factura = { kWh: 30000, cents: 9000 };
  const over = script.calcularReparto(factura, { a: 100, b: 300 });
  assert.equal(over.exceso, true);
  assert.deepEqual(Array.from(over.cents), [2250, 6750, 0]);
  assert.throws(() => script.calcularReparto(factura, { a: null, b: 130 }), /Faltan datos válidos/);
});

test("prepara texto copiable con el saldo pendiente y la cobertura", () => {
  const script = loadScript();
  const factura = script.leerFactura(mail("Del 10/03/2026 al 09/04/2026 - 30 días"), config);
  const message = script.textoWhatsApp(factura, script.calcularReparto(factura, { a: 70, b: 130 }));
  assert.match(message, /Planta baja: 70,00 kWh → 21,00 €/);
  assert.match(message, /Planta alta: 130,00 kWh → 39,00 €/);
  assert.match(message, /Pendiente de asignar: 100,00 kWh → 30,00 €/);
  assert.match(message, /cobertura completa de las lecturas está sin verificar/);
});

test("lee la factura cuando el servicio avanzado de Gmail entrega bytes", () => {
  const script = loadScript();
  const email = mail("Del 10/03/2026 al 09/04/2026 - 30 días");
  const part = email.payload.parts[0];
  part.body.data = Array.from(Buffer.from(part.body.data, "base64url"));
  assert.equal(script.leerFactura(email, config).cents, 9000);
});

test("añade el relleno que Apps Script requiere para Base64", () => {
  const script = loadScript();
  const encoded = Buffer.from("luz ña").toString("base64url");
  assert.notEqual(encoded.length % 4, 0);
  assert.equal(script.cuerpoPlano({ mimeType: "text/plain", body: { data: encoded } }), "luz ña");
});
