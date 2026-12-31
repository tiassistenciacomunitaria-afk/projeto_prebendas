import "dotenv/config";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { relative, resolve, sep } from "node:path";
import contratosHandler from "./api/contratos.js";
import controleHandler from "./api/controle.js";
import missoesHandler from "./api/missoes.js";
import missionariosHandler from "./api/missionarios.js";
import competenciasHandler from "./api/competencias.js";
import prebendasHandler from "./api/prebendas.js";
import gerarPdfsHandler from "./api/gerar-pdfs.js";
import sincronizarHandler from "./api/sincronizar.js";
import reciboHandler from "./api/recibo.js";
import prevGruposHandler from "./api/previdencia/grupos.js";
import prevMissoesHandler from "./api/previdencia/missoes.js";
import prevConfigHandler from "./api/previdencia/config.js";
import prevCobrancasHandler from "./api/previdencia/cobrancas.js";
import prevGerarPdfHandler from "./api/previdencia/gerar-pdf.js";
import prevEnviarEmailHandler from "./api/previdencia/enviar-email.js";
import prevWebhookHandler from "./api/previdencia/webhook-comprovante.js";
import prevAlertasHandler from "./api/previdencia/alertas.js";
import prevImportarHandler from "./api/previdencia/importar-planilha.js";
import { ensureTables } from "./api/_db.js";

const configuredDatabaseUrl = process.env.TURSO_URL || process.env.TURSO_DATABASE_URL;
process.env.TURSO_DATABASE_URL = configuredDatabaseUrl || "file:local.db";
const configuredAuthToken = process.env.TURSO_TOKEN || process.env.TURSO_AUTH_TOKEN;
if (configuredAuthToken) process.env.TURSO_AUTH_TOKEN = configuredAuthToken;
else delete process.env.TURSO_AUTH_TOKEN;

const root = dirname(fileURLToPath(import.meta.url));
const handlers = new Map([
  ["/api/contratos", contratosHandler],
  ["/api/controle", controleHandler],
  ["/api/missoes", missoesHandler],
  ["/api/missionarios", missionariosHandler],
  ["/api/competencias", competenciasHandler],
  ["/api/prebendas", prebendasHandler],
  ["/api/gerar-pdfs", gerarPdfsHandler],
  ["/api/sincronizar", sincronizarHandler],
  ["/api/recibo", reciboHandler],
  ["/api/previdencia/grupos", prevGruposHandler],
  ["/api/previdencia/missoes", prevMissoesHandler],
  ["/api/previdencia/config", prevConfigHandler],
  ["/api/previdencia/cobrancas", prevCobrancasHandler],
  ["/api/previdencia/gerar-pdf", prevGerarPdfHandler],
  ["/api/previdencia/enviar-email", prevEnviarEmailHandler],
  ["/api/previdencia/webhook-comprovante", prevWebhookHandler],
  ["/api/previdencia/alertas", prevAlertasHandler],
  ["/api/previdencia/importar-planilha", prevImportarHandler],
]);

async function readRequestBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 5 * 1024 * 1024) throw new Error("Corpo da requisição excede 5 MB.");
    chunks.push(chunk);
  }
  if (!chunks.length) return undefined;
  const text = Buffer.concat(chunks).toString("utf8");
  try { return JSON.parse(text); } catch { return text; }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost:3000");

  if (url.pathname === "/" || url.pathname === "/index.html") {
    try {
      await ensureTables();
      const html = await readFile(join(root, "index.html"));
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(html);
    } catch (error) {
      console.error("Local database or page unavailable:", error?.name || "Error");
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Banco local/servidor indisponível.");
    }
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/recibos/")) {
    try {
      const receiptRoot = resolve(root, "recibos");
      const target = resolve(root, decodeURIComponent(url.pathname.slice(1)));
      const pathFromReceiptRoot = relative(receiptRoot, target);
      if (!pathFromReceiptRoot || pathFromReceiptRoot.startsWith(`..${sep}`) || pathFromReceiptRoot === "..") {
        res.writeHead(403); res.end(); return;
      }
      const pdf = await readFile(target);
      res.writeHead(200, { "Content-Type":"application/pdf", "Content-Length":pdf.length, "Cache-Control":"private, no-store" });
      res.end(pdf);
    } catch {
      res.writeHead(404, { "Content-Type":"text/plain; charset=utf-8" }); res.end("Recibo não encontrado.");
    }
    return;
  }

  const statusMatch = url.pathname.match(/^\/api\/previdencia\/cobrancas\/(\d+)\/status$/);
  const handler = statusMatch ? prevCobrancasHandler : handlers.get(url.pathname);
  if (handler) {
    try {
      const body = ["GET", "HEAD"].includes(req.method) ? undefined : await readRequestBody(req);
      const queryObj = Object.fromEntries(url.searchParams.entries());
      if (statusMatch) queryObj.id = statusMatch[1];
      const adaptedReq = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        query: queryObj,
        body,
      };
      const adaptedRes = {
        statusCode: 200,
        headers: {},
        status(code) { this.statusCode = code; return this; },
        setHeader(name, value) { this.headers[name] = value; return this; },
        json(value) {
          if (res.writableEnded) return this;
          res.writeHead(this.statusCode, { "Content-Type": "application/json; charset=utf-8", ...this.headers });
          res.end(JSON.stringify(value));
          return this;
        },
      };
      await handler(adaptedReq, adaptedRes);
      if (!res.writableEnded) adaptedRes.status(204).json(null);
    } catch (error) {
      console.error("Local API request failed:", error);
      if (!res.headersSent) {
        res.writeHead(error.message.includes("5 MB") ? 413 : 400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: error.message }));
      }
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: "Rota não encontrada." }));
});

const port = Number(process.env.PORT || 3000);
server.listen(port, "0.0.0.0", () => {
  console.log(`Painel local disponível em http://localhost:${port}`);
  console.log("Credenciais do banco não serão exibidas.");
});
