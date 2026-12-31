import { ensureTables, getBody, getClient, sendError } from "../../api/_db.js";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Método não permitido." });
  }
  try {
    await ensureTables();
    const db = getClient();
    const body = getBody(req) || {};
    const grupoNome = String(body.grupo || "Diaconia").trim() || "Diaconia";
    const registros = Array.isArray(body.registros) ? body.registros : [];
    if (!registros.length) return res.status(400).json({ error: "Envie 'registros' com ao menos uma missão." });

    await db.execute({ sql: "INSERT OR IGNORE INTO missoes_grupos (nome) VALUES (?)", args: [grupoNome] });
    const gRow = await db.execute({ sql: "SELECT id FROM missoes_grupos WHERE lower(nome) = lower(?) LIMIT 1", args: [grupoNome] });
    const grupoId = Number(gRow.rows[0].id);

    let criadas = 0;
    let atualizadas = 0;
    for (const r of registros) {
      const nome = String(r?.nome || "").trim();
      if (!nome) continue;
      const qtd = Math.max(0, Number.parseInt(r?.qtd_missionarios_padrao ?? r?.qtd ?? 0, 10) || 0);
      const email = r?.email_cobranca ? String(r.email_cobranca).trim() : null;
      const existing = await db.execute({
        sql: "SELECT id FROM missoes WHERE lower(COALESCE(NULLIF(nome,''), local_casa)) = lower(?) LIMIT 1",
        args: [nome],
      });
      if (existing.rows.length) {
        await db.execute({
          sql: "UPDATE missoes SET grupo_id = ?, nome = ?, qtd_missionarios_padrao = ?, email_cobranca = COALESCE(?, email_cobranca), ativo = 1 WHERE id = ?",
          args: [grupoId, nome, qtd, email, Number(existing.rows[0].id)],
        });
        atualizadas += 1;
      } else {
        await db.execute({
          sql: `INSERT INTO missoes (nome_missao, local_casa, pais, eh_fundo_missoes, grupo_id, nome, email_cobranca, qtd_missionarios_padrao, ativo)
                VALUES (?, ?, 'Brasil', 0, ?, ?, ?, ?, 1)`,
          args: [nome, nome, grupoId, nome, email, qtd],
        });
        criadas += 1;
      }
    }

    return res.status(200).json({ grupo: grupoNome, grupo_id: grupoId, criadas, atualizadas });
  } catch (error) {
    return sendError(res, error);
  }
}
