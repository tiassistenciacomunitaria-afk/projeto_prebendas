import gruposHandler from "../lib/previdencia/grupos.js";
import missoesHandler from "../lib/previdencia/missoes.js";
import configHandler from "../lib/previdencia/config.js";
import cobrancasHandler from "../lib/previdencia/cobrancas.js";
import gerarPdfHandler from "../lib/previdencia/gerar-pdf.js";
import enviarEmailHandler from "../lib/previdencia/enviar-email.js";
import webhookHandler from "../lib/previdencia/webhook-comprovante.js";
import alertasHandler from "../lib/previdencia/alertas.js";
import importarHandler from "../lib/previdencia/importar-planilha.js";

const routes = {
  grupos: gruposHandler,
  missoes: missoesHandler,
  config: configHandler,
  cobrancas: cobrancasHandler,
  "gerar-pdf": gerarPdfHandler,
  "enviar-email": enviarEmailHandler,
  "webhook-comprovante": webhookHandler,
  alertas: alertasHandler,
  "importar-planilha": importarHandler,
};

export default async function handler(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  const query = req.query || Object.fromEntries(url.searchParams.entries());
  let route = String(query.route || "").trim().toLowerCase();

  if (!route) {
    const match = url.pathname.match(/^\/api\/previdencia\/([^/]+)/);
    if (match) route = match[1].toLowerCase();
  }
  const statusMatch = url.pathname.match(/^\/api\/previdencia\/cobrancas\/(\d+)\/status$/);
  if (statusMatch) {
    route = "cobrancas";
    req.query = { ...query, id: statusMatch[1] };
  }

  const target = routes[route];
  if (!target) {
    return res.status(404).json({ error: `Rota de previdência não encontrada: ${route || url.pathname}` });
  }
  return target(req, res);
}
