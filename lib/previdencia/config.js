import { ensureTables, getBody, getClient, sendError } from "../../api/_db.js";
import {
  DEFAULT_DIA_VENCIMENTO,
  DEFAULT_EMAIL_CONTATO,
  DEFAULT_VALOR_UNITARIO,
  buildDataVencimento,
  normalizeCompetencia,
} from "../../api/_previdencia.js";

export default async function handler(req, res) {
  try {
    await ensureTables();
    const db = getClient();
    const query = req.query || Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams.entries());

    if (req.method === "GET") {
      const comp = normalizeCompetencia(query.competencia || "01/2027");
      if (!comp) return res.status(400).json({ error: "Competência inválida. Use MM/AAAA." });
      const row = await db.execute({ sql: "SELECT * FROM previdencia_config WHERE competencia = ? LIMIT 1", args: [comp] });
      if (row.rows.length) return res.status(200).json(row.rows[0]);
      return res.status(200).json({
        competencia: comp,
        valor_unitario: DEFAULT_VALOR_UNITARIO,
        dia_vencimento_padrao: DEFAULT_DIA_VENCIMENTO,
        email_contato: DEFAULT_EMAIL_CONTATO,
      });
    }

    if (req.method === "PUT" || req.method === "POST") {
      const body = getBody(req) || {};
      const comp = normalizeCompetencia(body.competencia);
      if (!comp) return res.status(400).json({ error: "Competência inválida. Use MM/AAAA." });
      const valorUnitario = Number(body.valor_unitario ?? DEFAULT_VALOR_UNITARIO);
      if (!Number.isFinite(valorUnitario) || valorUnitario <= 0) {
        return res.status(400).json({ error: "valor_unitario deve ser maior que zero." });
      }
      const diaVenc = Math.min(Math.max(Number.parseInt(body.dia_vencimento_padrao ?? DEFAULT_DIA_VENCIMENTO, 10) || DEFAULT_DIA_VENCIMENTO, 1), 31);
      const emailContato = String(body.email_contato || DEFAULT_EMAIL_CONTATO).trim();

      await db.execute({
        sql: `INSERT INTO previdencia_config (competencia, valor_unitario, dia_vencimento_padrao, email_contato, atualizado_em)
              VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
              ON CONFLICT(competencia) DO UPDATE SET
                valor_unitario = excluded.valor_unitario,
                dia_vencimento_padrao = excluded.dia_vencimento_padrao,
                email_contato = excluded.email_contato,
                atualizado_em = CURRENT_TIMESTAMP`,
        args: [comp, valorUnitario, diaVenc, emailContato],
      });

      // Recalcula automaticamente apenas cobranças ainda abertas (PENDENTE / ENVIADO / VENCIDO); nunca altera PAGO!
      const newDue = buildDataVencimento(comp, diaVenc);
      const recalc = await db.execute({
        sql: `UPDATE previdencia_cobrancas
              SET valor_unitario = ?,
                  valor_total = ROUND(qtd_missionarios * ?, 2),
                  data_vencimento = ?,
                  atualizado_em = CURRENT_TIMESTAMP
              WHERE competencia = ? AND status_pagamento IN ('PENDENTE', 'ENVIADO', 'VENCIDO')`,
        args: [valorUnitario, valorUnitario, newDue, comp],
      });

      return res.status(200).json({
        competencia: comp,
        valor_unitario: valorUnitario,
        dia_vencimento_padrao: diaVenc,
        email_contato: emailContato,
        recalculadas: Number(recalc.rowsAffected || 0),
      });
    }

    res.setHeader("Allow", "GET, POST, PUT");
    return res.status(405).json({ error: "Método não permitido." });
  } catch (error) {
    return sendError(res, error);
  }
}
