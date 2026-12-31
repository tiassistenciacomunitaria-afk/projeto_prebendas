import { ensureTables, getBody, getClient, getId, sendError } from "../../api/_db.js";
import {
  DEFAULT_DIA_VENCIMENTO,
  DEFAULT_EMAIL_CONTATO,
  DEFAULT_VALOR_UNITARIO,
  VALID_STATUS,
  buildCodigoReferencia,
  buildDataVencimento,
  normalizeCompetencia,
} from "../../api/_previdencia.js";

async function getConfig(db, comp) {
  const row = await db.execute({ sql: "SELECT * FROM previdencia_config WHERE competencia = ? LIMIT 1", args: [comp] });
  if (row.rows.length) return row.rows[0];
  return {
    competencia: comp,
    valor_unitario: DEFAULT_VALOR_UNITARIO,
    dia_vencimento_padrao: DEFAULT_DIA_VENCIMENTO,
    email_contato: DEFAULT_EMAIL_CONTATO,
  };
}

export default async function handler(req, res) {
  try {
    await ensureTables();
    const db = getClient();
    const query = req.query || Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams.entries());

    if (req.method === "GET") {
      const comp = normalizeCompetencia(query.competencia || "01/2027");
      if (!comp) return res.status(400).json({ error: "Competência inválida." });
      const config = await getConfig(db, comp);
      const rows = await db.execute({
        sql: `SELECT c.*,
                     COALESCE(NULLIF(m.nome, ''), m.nome_missao, m.local_casa) AS missao_nome,
                     COALESCE(m.email_cobranca, '') AS missao_email,
                     COALESCE(g.nome, 'Sem grupo') AS grupo_nome
              FROM previdencia_cobrancas c
              JOIN missoes m ON m.id = c.missao_id
              LEFT JOIN missoes_grupos g ON g.id = m.grupo_id
              WHERE c.competencia = ?
              ORDER BY COALESCE(g.nome, 'ZZZ') COLLATE NOCASE ASC,
                       COALESCE(NULLIF(m.nome, ''), m.nome_missao, m.local_casa) COLLATE NOCASE ASC`,
        args: [comp],
      });

      const resumo = { total_previsto: 0, total_pago: 0, total_aberto: 0, total_vencido: 0, comprovantes_confirmar: 0 };
      const porGrupo = {};
      for (const r of rows.rows) {
        const val = Number(r.valor_total || 0);
        resumo.total_previsto += val;
        if (r.status_pagamento === "PAGO") resumo.total_pago += val;
        else {
          resumo.total_aberto += val;
          if (r.status_pagamento === "VENCIDO") resumo.total_vencido += val;
          if (r.status_pagamento === "COMPROVANTE_RECEBIDO") resumo.comprovantes_confirmar += 1;
        }
        const gName = r.grupo_nome || "Sem grupo";
        porGrupo[gName] ??= { grupo: gName, previsto: 0, pago: 0 };
        porGrupo[gName].previsto += val;
        if (r.status_pagamento === "PAGO") porGrupo[gName].pago += val;
      }

      return res.status(200).json({
        competencia: comp,
        config,
        resumo,
        por_grupo: Object.values(porGrupo),
        data: rows.rows,
      });
    }

    const body = getBody(req) || {};

    // POST = gerar cobranças do mês para todas as missões ativas com qtd > 0
    if (req.method === "POST") {
      const comp = normalizeCompetencia(body.competencia);
      if (!comp) return res.status(400).json({ error: "Competência inválida. Use MM/AAAA." });
      const config = await getConfig(db, comp);
      const unit = Number(config.valor_unitario || DEFAULT_VALOR_UNITARIO);
      const due = buildDataVencimento(comp, config.dia_vencimento_padrao || DEFAULT_DIA_VENCIMENTO);

      const missoes = await db.execute(
        "SELECT id, COALESCE(qtd_missionarios_padrao, 0) AS qtd FROM missoes WHERE COALESCE(ativo, 1) = 1 AND COALESCE(qtd_missionarios_padrao, 0) > 0"
      );
      let generated = 0;
      for (const m of missoes.rows) {
        const qtd = Number(m.qtd || 0);
        const ref = buildCodigoReferencia(comp, Number(m.id));
        const total = Math.round(qtd * unit * 100) / 100;
        const result = await db.execute({
          sql: `INSERT OR IGNORE INTO previdencia_cobrancas
                (competencia, missao_id, codigo_referencia, qtd_missionarios, valor_unitario, valor_total, data_vencimento, status_pagamento, origem_status)
                VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDENTE', 'SISTEMA')`,
          args: [comp, Number(m.id), ref, qtd, unit, total, due],
        });
        if (Number(result.rowsAffected) > 0) generated += 1;
      }
      return res.status(200).json({ competencia: comp, generated, total_missoes: missoes.rows.length });
    }

    // PATCH = alteração manual de status (usado também por /api/previdencia/cobrancas/:id/status)
    if (req.method === "PATCH") {
      const id = getId(req, body) || Number(query.id);
      if (!id || !Number.isSafeInteger(id)) return res.status(400).json({ error: "Informe um id válido." });
      const status = String(body.status_pagamento || body.status || "").toUpperCase();
      if (!VALID_STATUS.includes(status)) return res.status(400).json({ error: "Status inválido." });
      const obs = body.obs_comprovante !== undefined ? (body.obs_comprovante ? String(body.obs_comprovante).trim() : null) : undefined;
      const dataPagamento = status === "PAGO"
        ? (body.data_pagamento ? String(body.data_pagamento).slice(0, 10) : new Date().toISOString().slice(0, 10))
        : (body.data_pagamento === null ? null : undefined);

      const updates = ["status_pagamento = ?", "origem_status = 'MANUAL'", "atualizado_em = CURRENT_TIMESTAMP"];
      const args = [status];
      if (obs !== undefined) { updates.push("obs_comprovante = ?"); args.push(obs); }
      if (dataPagamento !== undefined) { updates.push("data_pagamento = ?"); args.push(dataPagamento); }
      if (status === "COMPROVANTE_RECEBIDO") { updates.push("data_comprovante = COALESCE(data_comprovante, ?)"); args.push(new Date().toISOString()); }
      args.push(id);

      const result = await db.execute({ sql: `UPDATE previdencia_cobrancas SET ${updates.join(", ")} WHERE id = ?`, args });
      if (!Number(result.rowsAffected)) return res.status(404).json({ error: "Cobrança não encontrada." });
      return res.status(200).json({ id, status_pagamento: status, origem_status: "MANUAL", updated: true });
    }

    // PUT = editar qtd / link_fatura / data_vencimento / email_cobranca
    if (req.method === "PUT") {
      const id = getId(req, body);
      if (!id) return res.status(400).json({ error: "Informe um id válido." });
      const cur = await db.execute({ sql: "SELECT * FROM previdencia_cobrancas WHERE id = ? LIMIT 1", args: [id] });
      if (!cur.rows.length) return res.status(404).json({ error: "Cobrança não encontrada." });
      const row = cur.rows[0];
      const qtd = body.qtd_missionarios !== undefined ? Math.max(0, Number.parseInt(body.qtd_missionarios, 10) || 0) : Number(row.qtd_missionarios);
      const unit = Number(row.valor_unitario);
      const total = Math.round(qtd * unit * 100) / 100;
      const link = body.link_fatura !== undefined ? (body.link_fatura ? String(body.link_fatura).trim() : null) : row.link_fatura;
      const due = body.data_vencimento ? String(body.data_vencimento).slice(0, 10) : row.data_vencimento;

      await db.execute({
        sql: "UPDATE previdencia_cobrancas SET qtd_missionarios = ?, valor_total = ?, link_fatura = ?, data_vencimento = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = ?",
        args: [qtd, total, link, due, id],
      });
      if (body.email_cobranca !== undefined) {
        await db.execute({
          sql: "UPDATE missoes SET email_cobranca = ? WHERE id = ?",
          args: [body.email_cobranca ? String(body.email_cobranca).trim() : null, Number(row.missao_id)],
        });
      }
      return res.status(200).json({ id, qtd_missionarios: qtd, valor_total: total, updated: true });
    }

    res.setHeader("Allow", "GET, POST, PUT, PATCH");
    return res.status(405).json({ error: "Método não permitido." });
  } catch (error) {
    return sendError(res, error);
  }
}
