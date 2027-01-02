import { ensureTables, getBody, getClient, getId, sendError } from "./_db.js";
import { fetchSheetTabRows, pickField, rowsToObjects } from "./_sheets.js";

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const editableFields = {
  email_principal: "email_principal",
  email_secundario: "email_secundario",
  whatsapp: "whatsapp",
  missao_id: "missao_id",
  nao_enviar_padrao: "nao_enviar_padrao",
  situacao_ativo: "situacao_ativo",
};

function normalizeCpf(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length > 0 && digits.length <= 11 ? digits.padStart(11, "0") : null;
}

function asFlag(value, fallback = null) {
  if (value === undefined) return fallback;
  if ([true, 1, "1", "SIM", "sim", "true"].includes(value)) return 1;
  if ([false, 0, "0", "NÃO", "NAO", "não", "nao", "false"].includes(value)) return 0;
  return null;
}

export default async function handler(req, res) {
  try {
    await ensureTables();
    const db = getClient();

    if (req.method === "GET") {
      const query = req.query || Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams.entries());
      const busca = String(query.busca || "").trim();
      const requestedLimit = Number.parseInt(query.limit, 10);
      const requestedOffset = Number.parseInt(query.offset, 10);
      const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 500) : 100;
      const offset = Number.isFinite(requestedOffset) ? Math.max(requestedOffset, 0) : 0;
      const where = busca ? "WHERE m.nome LIKE ? OR m.cpf LIKE ? OR m.email_principal LIKE ? OR m.email_secundario LIKE ?" : "";
      const search = `%${busca}%`;
      const args = busca ? [search, search, search, search] : [];
      const [rows, count] = await Promise.all([
        db.execute({
          sql: `SELECT m.*, mi.nome_missao, mi.local_casa, mi.pais FROM missionarios m LEFT JOIN missoes mi ON mi.id = m.missao_id ${where} ORDER BY m.nome COLLATE NOCASE ASC, m.id ASC LIMIT ? OFFSET ?`,
          args: [...args, limit, offset],
        }),
        db.execute({
          sql: `SELECT COUNT(*) AS total FROM missionarios m ${where}`,
          args,
        }),
      ]);
      return res.status(200).json({ data: rows.rows, total: Number(count.rows[0].total), limit, offset });
    }

    const body = getBody(req);
    if (req.method === "POST") {
      if (!body || typeof body !== "object" || Array.isArray(body)) return res.status(400).json({ error: "Corpo JSON inválido." });
      if (body.action === "sync_planilha") {
        const tabs = Array.isArray(body.abas) && body.abas.length
          ? body.abas.map((t) => String(t || "").trim()).filter(Boolean)
          : ["Cadastro de Pessoa"];
        let criadas = 0; let atualizadas = 0; let ignoradas = 0; const erros_abas = [];
        for (const tabName of tabs) {
          try {
            const rows = await fetchSheetTabRows(tabName, body.url_planilha);
            const objs = rowsToObjects(rows, ["cpf", "nome"]);
            for (const o of objs) {
              const cpf = normalizeCpf(pickField(o, "cpf"));
              const nome = pickField(o, "nome", "missionario");
              if (!cpf || !nome) { ignoradas += 1; continue; }
              const email = pickField(o, "email principal", "e-mail", "email");
              const emailSec = pickField(o, "email secundario");
              const whatsapp = pickField(o, "whatsapp", "telefone");
              const missaoNome = pickField(o, "missao", "local casa");
              const naoEnviar = asFlag(pickField(o, "nao enviar"), 0);
              const ativo = asFlag(pickField(o, "ativo", "situacao ativo"), 1);
              let missaoId = null;
              if (missaoNome) {
                const foundM = await db.execute({
                  sql: "SELECT id FROM missoes WHERE lower(nome_missao) = lower(?) OR lower(local_casa) = lower(?) LIMIT 1",
                  args: [missaoNome, missaoNome],
                });
                if (foundM.rows.length) missaoId = Number(foundM.rows[0].id);
                else {
                  await db.execute({
                    sql: "INSERT OR IGNORE INTO missoes (nome_missao, local_casa, pais, eh_fundo_missoes) VALUES (?, ?, 'Brasil', 0)",
                    args: [missaoNome, missaoNome],
                  });
                  const foundAgain = await db.execute({
                    sql: "SELECT id FROM missoes WHERE lower(trim(local_casa)) = lower(trim(?)) OR lower(trim(nome_missao)) = lower(trim(?)) LIMIT 1",
                    args: [missaoNome, missaoNome],
                  });
                  if (foundAgain.rows.length) missaoId = Number(foundAgain.rows[0].id);
                }
              }
              const existing = await db.execute({ sql: "SELECT id FROM missionarios WHERE cpf = ? LIMIT 1", args: [cpf] });
              if (existing.rows.length) {
                await db.execute({
                  sql: `UPDATE missionarios SET
                          nome = ?,
                          email_principal = CASE WHEN ? != '' THEN ? ELSE email_principal END,
                          email_secundario = CASE WHEN ? != '' THEN ? ELSE email_secundario END,
                          whatsapp = CASE WHEN ? != '' THEN ? ELSE whatsapp END,
                          missao_id = COALESCE(?, missao_id),
                          situacao_ativo = COALESCE(?, situacao_ativo),
                          nao_enviar_padrao = COALESCE(?, nao_enviar_padrao)
                        WHERE id = ?`,
                  args: [nome, email, email, emailSec, emailSec, whatsapp, whatsapp, missaoId, ativo, naoEnviar, Number(existing.rows[0].id)],
                });
                atualizadas += 1;
              } else {
                await db.execute({
                  sql: "INSERT INTO missionarios (nome, cpf, email_principal, email_secundario, whatsapp, missao_id, situacao_ativo, nao_enviar_padrao) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                  args: [nome, cpf, email || "", emailSec || null, whatsapp || null, missaoId, ativo ?? 1, naoEnviar ?? 0],
                });
                criadas += 1;
              }
            }
          } catch (err) {
            erros_abas.push({ aba: tabName, error: err?.message || "Erro ao ler aba." });
          }
        }
        return res.status(200).json({ abas: tabs, criadas, atualizadas, ignoradas, erros_abas });
      }
      const nome = String(body.nome || "").trim();
      const cpf = normalizeCpf(body.cpf);
      const email = String(body.email_principal || body.email || "").trim();
      if (!nome || !cpf) return res.status(400).json({ error: "Nome e CPF válido são obrigatórios." });
      if (!emailPattern.test(email)) return res.status(400).json({ error: "Informe um e-mail principal válido." });
      const missionId = body.missao_id === undefined || body.missao_id === null || body.missao_id === "" ? null : Number(body.missao_id);
      if (missionId !== null && (!Number.isSafeInteger(missionId) || missionId < 1)) return res.status(400).json({ error: "missao_id inválido." });
      try {
        const result = await db.execute({
          sql: `INSERT INTO missionarios (nome, cpf, pis_nit, nacionalidade, naturalidade, data_nascimento, sexo, estado_civil, qtd_filhos, email_principal, email_secundario, whatsapp, missao_id, situacao_ativo, nao_enviar_padrao)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [nome, cpf, body.pis_nit || null, body.nacionalidade || null, body.naturalidade || null, body.data_nascimento || null, body.sexo || null, body.estado_civil || null, Number(body.qtd_filhos || 0), email, body.email_secundario || null, body.whatsapp || null, missionId, asFlag(body.situacao_ativo, 1), asFlag(body.nao_enviar_padrao, 0)],
        });
        return res.status(201).json({ id: Number(result.lastInsertRowid), cpf });
      } catch (error) {
        if (String(error.message).includes("UNIQUE constraint failed: missionarios.cpf")) return res.status(409).json({ error: "Já existe um missionário com este CPF." });
        throw error;
      }
    }

    if (req.method === "PUT") {
      if (!body || typeof body !== "object" || Array.isArray(body)) return res.status(400).json({ error: "Corpo JSON inválido." });
      const id = getId(req, body);
      if (!id) return res.status(400).json({ error: "Informe um id válido." });
      const updates = [];
      for (const [input, column] of Object.entries(editableFields)) {
        if (body[input] === undefined) continue;
        let value = body[input];
        if (input === "email_principal") {
          value = String(value || "").trim();
          if (!emailPattern.test(value)) return res.status(400).json({ error: "Informe um e-mail principal válido." });
        } else if (input === "missao_id") {
          value = value === "" || value === null ? null : Number(value);
          if (value !== null && (!Number.isSafeInteger(value) || value < 1)) return res.status(400).json({ error: "missao_id inválido." });
        } else if (input === "nao_enviar_padrao" || input === "situacao_ativo") {
          value = asFlag(value);
          if (value === null) return res.status(400).json({ error: `${input} deve ser 0 ou 1.` });
        } else if (value === "") value = null;
        updates.push([column, value]);
      }
      if (!updates.length) return res.status(400).json({ error: "Nenhum campo permitido para atualização." });
      const result = await db.execute({
        sql: `UPDATE missionarios SET ${updates.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`,
        args: [...updates.map(([, value]) => value), id],
      });
      if (!Number(result.rowsAffected)) return res.status(404).json({ error: "Missionário não encontrado." });
      return res.status(200).json({ id, updated: true });
    }

    if (req.method === "DELETE") {
      const id = getId(req, body || {});
      if (!id) return res.status(400).json({ error: "Informe um id válido." });
      const query = req.query || Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams.entries());
      const deactivate = body?.inativar !== false && body?.inativar !== 0 && body?.inativar !== "0" && query.inativar !== "0";
      const result = deactivate
        ? await db.execute({ sql: "UPDATE missionarios SET situacao_ativo = 0 WHERE id = ?", args: [id] })
        : await db.execute({ sql: "DELETE FROM missionarios WHERE id = ?", args: [id] });
      if (!Number(result.rowsAffected)) return res.status(404).json({ error: "Missionário não encontrado." });
      return res.status(200).json({ id, deactivated: deactivate, deleted: !deactivate });
    }

    res.setHeader("Allow", "GET, POST, PUT, DELETE");
    return res.status(405).json({ error: "Método não permitido." });
  } catch (error) {
    return sendError(res, error);
  }
}
