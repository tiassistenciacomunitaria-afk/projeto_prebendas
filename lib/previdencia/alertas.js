import { ensureTables, getBody, getClient, sendError } from "../../api/_db.js";
import { DEFAULT_EMAIL_CONTATO, enviarEmailAppsScript, formatDateBR, formatMoneyBR } from "../../api/_previdencia.js";

function daysDiff(isoDue, todayIso) {
  const due = new Date(`${isoDue}T00:00:00Z`);
  const today = new Date(`${todayIso}T00:00:00Z`);
  return Math.round((due.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Método não permitido." });
  }
  try {
    await ensureTables();
    const db = getClient();
    const body = getBody(req) || {};
    const dryRun = Boolean(body.dry_run);
    const todayIso = new Date().toISOString().slice(0, 10);

    const rows = await db.execute({
      sql: `SELECT c.*, m.nome AS m_nome, m.nome_missao, m.local_casa, m.email_cobranca,
                   cfg.email_contato
            FROM previdencia_cobrancas c
            JOIN missoes m ON m.id = c.missao_id
            LEFT JOIN previdencia_config cfg ON cfg.competencia = c.competencia
            WHERE c.status_pagamento IN ('PENDENTE', 'ENVIADO', 'VENCIDO')`,
    });

    const summary = { checked: rows.rows.length, d5: 0, d0: 0, vencido: 0, erros: [] };
    for (const row of rows.rows) {
      const diff = daysDiff(String(row.data_vencimento).slice(0, 10), todayIso);
      const email = String(row.email_cobranca || "").trim();
      const missaoNome = row.m_nome || row.nome_missao || row.local_casa || `Missão #${row.missao_id}`;
      const contact = row.email_contato || DEFAULT_EMAIL_CONTATO;

      try {
        // D-5: 5 dias antes do vencimento
        if (diff === 5 && !row.alerta_d5_em) {
          if (!dryRun && email) {
            await enviarEmailAppsScript({
              to: email,
              subject: `[${row.codigo_referencia}] Lembrete: Previdência ${row.competencia} vence em 5 dias`,
              body: `Shalom!\n\nLembrete preventivo: a cobrança de Previdência Social (${missaoNome}, comp. ${row.competencia}) no valor de ${formatMoneyBR(row.valor_total)} vence em ${formatDateBR(row.data_vencimento)}.\n\nDúvidas: ${contact}`,
            });
            await db.execute({ sql: "UPDATE previdencia_cobrancas SET alerta_d5_em = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?", args: [new Date().toISOString(), Number(row.id)] });
          }
          summary.d5 += 1;
        }
        // D-0: no dia do vencimento
        else if (diff === 0 && !row.alerta_d0_em) {
          if (!dryRun && email) {
            await enviarEmailAppsScript({
              to: email,
              subject: `[${row.codigo_referencia}] Aviso: Previdência ${row.competencia} vence hoje`,
              body: `Shalom!\n\nA cobrança de Previdência Social (${missaoNome}, comp. ${row.competencia}) no valor de ${formatMoneyBR(row.valor_total)} vence hoje (${formatDateBR(row.data_vencimento)}).\n\nCaso já tenha pago, responda este e-mail com o comprovante.\nDúvidas: ${contact}`,
            });
            await db.execute({ sql: "UPDATE previdencia_cobrancas SET alerta_d0_em = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?", args: [new Date().toISOString(), Number(row.id)] });
          }
          summary.d0 += 1;
        }
        // D+1 ou mais: vencido e não pago
        else if (diff < 0) {
          if (!dryRun && row.status_pagamento !== "VENCIDO") {
            await db.execute({ sql: "UPDATE previdencia_cobrancas SET status_pagamento = 'VENCIDO', origem_status = 'SISTEMA', atualizado_em = CURRENT_TIMESTAMP WHERE id = ?", args: [Number(row.id)] });
          }
          if (!row.alerta_vencido_em) {
            if (!dryRun && email) {
              await enviarEmailAppsScript({
                to: email,
                subject: `[${row.codigo_referencia}] Em atraso: Previdência ${row.competencia}`,
                body: `Shalom!\n\nIdentificamos que a cobrança de Previdência Social (${missaoNome}, comp. ${row.competencia}) no valor de ${formatMoneyBR(row.valor_total)}, vencida em ${formatDateBR(row.data_vencimento)}, encontra-se em aberto.\n\nCaso já tenha efetuado o pagamento, envie o comprovante respondendo este e-mail.\nDúvidas: ${contact}`,
              });
              await db.execute({ sql: "UPDATE previdencia_cobrancas SET alerta_vencido_em = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?", args: [new Date().toISOString(), Number(row.id)] });
            }
            summary.vencido += 1;
          }
        }
      } catch (err) {
        summary.erros.push({ id: Number(row.id), codigo_referencia: row.codigo_referencia, error: err?.message || "Erro no alerta." });
      }
    }

    return res.status(200).json(summary);
  } catch (error) {
    return sendError(res, error);
  }
}
