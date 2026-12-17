const API = "https://historico-sierra-blanca-final.vercel.app/api/ha/summary";
const DAY = 86400000;
const HEADERS = [
  "Factura", "ID Gmail", "Estado", "Inicio", "Cierre", "Último día consultado",
  "kWh Repsol", "kWh baja", "kWh alta", "kWh sin asignar", "Total €",
  "Baja €", "Alta €", "Sin asignar €", "Cobertura", "Mensaje",
];

function configuracion() {
  const values = PropertiesService.getScriptProperties().getProperties();
  for (const key of ["REMITENTE", "TITULAR", "DESTINATARIO", "HOJA_ID", "TOKEN_SUMARIO"]) {
    if (!values[key]?.trim()) throw new Error("Falta la propiedad " + key);
  }
  if (![values.REMITENTE, values.DESTINATARIO].every(v => /^[^\s"<>@]+@[^\s"<>@]+$/.test(v)) ||
      !/^[\p{L} ]+$/u.test(values.TITULAR) || !/^[a-f0-9]{64}$/i.test(values.TOKEN_SUMARIO)) {
    throw new Error("Revisa el remitente, el destinatario, el titular y el formato del token.");
  }
  return values;
}

function consultaGmail(config) {
  return 'from:' + config.REMITENTE + ' "' + config.TITULAR + '" Repsol subject:factura';
}

function cuerpoPlano(part) {
  if (part.mimeType === "text/plain" && !part.filename && part.body?.data) {
    const data = part.body.data;
    if (typeof data !== "string") return Utilities.newBlob(data).getDataAsString("UTF-8");
    const encoded = data.replace(/\s/g, "");
    const padded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, "=");
    return Utilities.newBlob(Utilities.base64DecodeWebSafe(padded)).getDataAsString("UTF-8");
  }
  for (const child of part.parts || []) {
    const text = cuerpoPlano(child);
    if (text) return text;
  }
  return "";
}

function fechaIso(es) {
  const [day, month, year] = es.split("/");
  const iso = year + "-" + month + "-" + day;
  const time = Date.parse(iso);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== iso) {
    throw new Error("El correo contiene una fecha inválida.");
  }
  return iso;
}

function leerFactura(email, config) {
  const from = (email.payload.headers || []).find(h => h.name.toLowerCase() === "from")?.value || "";
  const fromAddress = (from.match(/<([^<>]+)>$/)?.[1] || from).trim().toLowerCase();
  const body = cuerpoPlano(email.payload).replace(/[\s*]+/g, " ");
  const period = body.match(/\bDel (\d{2}\/\d{2}\/\d{4}) al (\d{2}\/\d{2}\/\d{4})\s*[-–—]\s*(\d{1,3})\s+d[ií]as\b/i);
  const energy = body.match(/\bEn este periodo:\s*(\d{1,3}(?:\.\d{3})*,\d{2}|\d+(?:,\d{2})?)\s*kWh\b/i);
  const total = body.match(/\bTotal a pagar\s*:?\s*(\d{1,3}(?:\.\d{3})*,\d{2}|\d+(?:,\d{2})?)\s*€/i);
  if (fromAddress !== config.REMITENTE.toLowerCase() ||
      !body.toLowerCase().includes(config.TITULAR.toLowerCase()) ||
      !/tufactura@informativo\.repsolluzygas\.com\b/i.test(body) ||
      !period || !energy || !total) {
    throw new Error("No se pudo validar el resumen de Repsol en este reenvío.");
  }
  const desde = fechaIso(period[1]);
  const cierre = fechaIso(period[2]);
  const days = Number(period[3]);
  const dayDifference = (Date.parse(cierre) - Date.parse(desde)) / DAY;
  if (days < 1 || days > 366 || (days !== dayDifference && days !== dayDifference + 1)) {
    throw new Error("Las fechas del correo no coinciden con los días facturados.");
  }
  const hasta = new Date(Date.parse(desde) + (days - 1) * DAY).toISOString().slice(0, 10);
  const centesimas = value => Math.round(Number(value.replace(/\./g, "").replace(",", ".")) * 100);
  const kWh = centesimas(energy[1]);
  const cents = centesimas(total[1]);
  if (!Number.isSafeInteger(kWh) || kWh <= 0 || !Number.isSafeInteger(cents)) {
    throw new Error("El consumo facturado o el importe requieren revisión.");
  }
  return { desde, cierre, hasta, days, kWh, cents };
}

function consultarSumario(factura, token) {
  const url = API + "?desde=" + factura.desde + "&hasta=" + factura.hasta;
  const response = UrlFetchApp.fetch(url, {
    headers: { Authorization: "Bearer " + token }, muteHttpExceptions: true, followRedirects: false,
  });
  const status = response.getResponseCode();
  if (status !== 200) throw new Error("Sierra Blanca devolvió HTTP " + status + ". Se volverá a intentar.");
  const data = JSON.parse(response.getContentText());
  if (data.unit !== "kWh" || data.timezone !== "Europe/Madrid" ||
      data.desde !== factura.desde || data.hasta !== factura.hasta) {
    throw new Error("El sumatorio no corresponde al periodo facturado.");
  }
  return data.totals || {};
}

function calcularReparto(factura, totals) {
  if (![totals.a, totals.b].every(value => Number.isFinite(value) && value >= 0)) {
    throw new Error("Faltan datos válidos de una o ambas plantas.");
  }
  const baja = Math.round(totals.a * 100);
  const alta = Math.round(totals.b * 100);
  const suma = baja + alta;
  const exceso = suma > factura.kWh;
  const restante = Math.max(0, factura.kWh - suma);
  const denominator = Math.max(suma, factura.kWh);
  const ideal = [baja, alta, restante].map(kWh => factura.cents * (kWh / denominator));
  const cents = ideal.map(Math.floor);
  const order = [0, 1, 2].sort((a, b) => (ideal[b] - cents[b]) - (ideal[a] - cents[a]));
  const remainder = factura.cents - cents.reduce((sum, value) => sum + value, 0);
  order.slice(0, remainder).forEach(i => { cents[i] += 1; });
  return { baja, alta, restante, exceso, cents };
}

function textoWhatsApp(factura, reparto) {
  const amount = value => (value / 100).toLocaleString("es-ES", {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
  const date = iso => iso.split("-").reverse().join("/");
  const lines = [
    "Hola. Os paso el reparto provisional de la factura de luz de Sierra Blanca del " +
      date(factura.desde) + " al " + date(factura.cierre) + ". Repsol facturó " +
      amount(factura.cents) + " € por " + amount(factura.kWh) + " kWh.",
    "",
    "• Planta baja: " + amount(reparto.baja) + " kWh → " + amount(reparto.cents[0]) + " €",
    "• Planta alta: " + amount(reparto.alta) + " kWh → " + amount(reparto.cents[1]) + " €",
  ];
  if (reparto.restante > 0) {
    lines.push("• Pendiente de asignar: " + amount(reparto.restante) + " kWh → " +
      amount(reparto.cents[2]) + " €");
  }
  lines.push("", "La cobertura completa de las lecturas está sin verificar.");
  if (reparto.exceso) lines.push("Las lecturas superan el consumo facturado. Revisad la diferencia antes de cerrar el reparto.");
  return lines.join("\n");
}

function abrirHistorial(config) {
  const book = SpreadsheetApp.openById(config.HOJA_ID);
  const sheet = book.getSheetByName("Facturas Sierra Blanca") || book.insertSheet("Facturas Sierra Blanca");
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function registrarAviso(sheet, row, recipient, subject, body) {
  // Se reserva antes de enviar. Si se interrumpe el envío, comprueba Enviados
  // y la fila antes de repetirlo.
  row[2] = "Envío por verificar";
  sheet.appendRow(row);
  SpreadsheetApp.flush();
  const rowNumber = sheet.getLastRow();
  MailApp.sendEmail(recipient, subject, body);
  sheet.getRange(rowNumber, 3).setValue("Enviado");
  SpreadsheetApp.flush();
}

function procesarFacturas() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const config = configuracion();
    const since = Math.floor(Number(config.DESDE_RECEPCION) / 1000);
    if (!Number.isSafeInteger(since) || since <= 0) throw new Error("Ejecuta instalarRevisionDiaria primero.");
    const sheet = abrirHistorial(config);
    const processed = new Set(sheet.getDataRange().getValues().slice(1).flatMap(row => row.slice(0, 2)));
    let pageToken;
    do {
      const page = Gmail.Users.Messages.list("me", {
        q: consultaGmail(config) + " after:" + since, maxResults: 50, pageToken,
      });
      for (const item of page.messages || []) {
        if (processed.has(item.id)) continue;
        const email = Gmail.Users.Messages.get("me", item.id, { format: "full" });
        let factura;
        let reparto;
        let reason;
        try {
          factura = leerFactura(email, config);
        } catch (error) {
          reason = error.message;
        }
        const key = factura ? [factura.desde, factura.cierre, factura.kWh, factura.cents].join("/") : item.id;
        if (processed.has(key)) continue;
        if (factura) {
          const totals = consultarSumario(factura, config.TOKEN_SUMARIO);
          try {
            reparto = calcularReparto(factura, totals);
          } catch (error) {
            reason = error.message;
          }
        }
        if (reason) {
          const body = reason + "\n\nCorreo para revisar\nhttps://mail.google.com/mail/u/0/#all/" + item.id;
          registrarAviso(sheet, [key, item.id, "", "", "", "", "", "", "", "", "", "", "", "", "Revisar", body],
            config.DESTINATARIO, "Sierra Blanca · Factura pendiente de revisar", body);
        } else {
          const message = textoWhatsApp(factura, reparto);
          registrarAviso(sheet, [
            key, item.id, "", factura.desde, factura.cierre, factura.hasta, factura.kWh / 100,
            reparto.baja / 100, reparto.alta / 100, reparto.restante / 100, factura.cents / 100,
            ...reparto.cents.map(x => x / 100), "Sin verificar", message,
          ], config.DESTINATARIO, "Sierra Blanca · Reparto provisional de la luz · " + factura.cierre,
          "Mensaje para copiar a WhatsApp\n\n" + message);
        }
        processed.add(item.id);
        processed.add(key);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
  } finally {
    lock.releaseLock();
  }
}

function probarUltimaFactura() {
  const config = configuracion();
  const page = Gmail.Users.Messages.list("me", { q: consultaGmail(config), maxResults: 1 });
  if (!page.messages?.length) throw new Error("No se encontró un reenvío de Repsol.");
  const email = Gmail.Users.Messages.get("me", page.messages[0].id, { format: "full" });
  const factura = leerFactura(email, config);
  const reparto = calcularReparto(factura, consultarSumario(factura, config.TOKEN_SUMARIO));
  const message = textoWhatsApp(factura, reparto);
  MailApp.sendEmail(config.DESTINATARIO, "Sierra Blanca · Prueba del aviso automático",
    "Mensaje para copiar a WhatsApp\n\n" + message);
}

function instalarRevisionDiaria() {
  const config = configuracion();
  abrirHistorial(config);
  const properties = PropertiesService.getScriptProperties();
  if (!properties.getProperty("DESDE_RECEPCION")) {
    properties.setProperty("DESDE_RECEPCION", String(Date.now()));
  }
  if (!ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === "procesarFacturas")) {
    ScriptApp.newTrigger("procesarFacturas").timeBased().everyDays(1).atHour(9)
      .inTimezone("Europe/Madrid").create();
  }
}
