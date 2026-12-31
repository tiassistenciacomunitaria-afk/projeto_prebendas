import { ensureTables, getBody, getClient, sendError } from "../../api/_db.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Método não permitido." });
  }
  try {
    const expectedToken = (process.env.PREVIDENCIA_WEBHOOK_TOKEN || "").trim();
    const providedToken = String(req.headers?.["x-webhook-token"] || req.headers?.["X-Webhook-Token"] || "").trim();
    if (!expectedToken || providedToken !== expectedToken) {
      return res.status(401).json({ error: "Token de webhook inválido ou ausente." });
    }

    await ensureTables();
    const db = getClient();
    const body = getBody(req) || {};
    const codigoRef = String(body.codigo_referencia || "").trim().toUpperCase();
    if (!codigoRef) return res.status(400).json({ error: "codigo_referencia é obrigatório." });

    const existing = await db.execute({
      sql: "SELECT id, status_pagamento FROM previdencia_cobrancas WHERE upper(codigo_referencia) = ? LIMIT 1",
      args: [codigoRef],
    });
    if (!existing.rows.length) return res.status(404).json({ error: "Cobrança não encontrada para este código." });

    const row = existing.rows[0];
    if (row.status_pagamento === "PAGO") {
      return res.status(200).json({ ok: true, id: Number(row.id), ignored: true, reason: "Cobrança já está PAGO." });
    }

    const obsParts = [];
    if (body.tem_anexo) obsParts.push("Anexo recebido");
    if (body.resumo) obsParts.push(String(body.resumo).slice(0, 200));
    const obs = obsParts.join(" · ") || "Comprovante detectado via Gmail/Apps Script";
    const dataComp = body.data ? String(body.data) : new Date().toISOString();

    await db.execute({
      sql: `UPDATE previdencia_cobrancas
            SET status_pagamento = 'COMPROVANTE_RECEBIDO',
                origem_status = 'WEBHOOK_EMAIL',
                data_comprovante = ?,
                obs_comprovante = ?,
                atualizado_em = CURRENT_TIMESTAMP
            WHERE id = ? AND status_pagamento != 'PAGO'`,
      args: [dataComp, obs, Number(row.id)],
    });

    return res.status(200).json({ ok: true, id: Number(row.id), codigo_referencia: codigoRef, status_pagamento: "COMPROVANTE_RECEBIDO" });
  } catch (error) {
    return sendError(res, error);
  }
}
