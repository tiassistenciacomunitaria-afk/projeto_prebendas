import { ensureTables, getBody, getClient, getId, sendError } from "./_db.js";
import { fetchSheetTabRows, pickField, rowsToObjects } from "./_sheets.js";

function normalizeCpf(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length && digits.length <= 11 ? digits.padStart(11, "0") : null;
}

function money(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const text = String(value ?? "").trim().replace(/R\$\s?/i, "").replace(/\s/g, "");
  if (!text || /^#(?:VALUE!|REF!|N\/A|DIV\/0!|NAME\?|NUM!|NULL!)/i.test(text)) return 0;
  const normalized = text.includes(",") ? text.replace(/\./g, "").replace(",", ".") : text;
  const parsed = Number(normalized.replace(/[^\d.-]/g, ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function skipFlag(value) {
  return value === true || value === 1 || ["SIM", "TRUE", "1", "YES"].includes(String(value ?? "").trim().toUpperCase());
}

function rowValue(record, ...keys) {
  for (const key of keys) if (record[key] !== undefined) return record[key];
  return undefined;
}

async function findMissionId(db, record) {
  if (record.missao_id !== undefined && record.missao_id !== null && record.missao_id !== "") {
    const id = Number(record.missao_id);
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  const mission = String(rowValue(record, "missao", "MISSÃO", "nome_missao", "local_casa") || "").trim();
  if (!mission) return null;
  const found = await db.execute({
    sql: "SELECT id FROM missoes WHERE lower(nome_missao) = lower(?) OR lower(local_casa) = lower(?) LIMIT 1",
    args: [mission, mission],
  });
  return found.rows.length ? Number(found.rows[0].id) : null;
}

async function findOrCreateMissionary(db, record, cpf) {
  const existing = await db.execute({ sql: "SELECT id, nao_enviar_padrao FROM missionarios WHERE cpf = ? LIMIT 1", args: [cpf] });
  if (existing.rows.length) return { id:Number(existing.rows[0].id), skip:Number(existing.rows[0].nao_enviar_padrao) === 1 };

  const name = String(rowValue(record, "nome", "NOME", "name") || "").trim();
  if (!name) return null;
  const missionId = await findMissionId(db, record);
  const email = String(rowValue(record, "email_principal", "email", "EMAIL", "E-MAIL") || "").trim();
  const secondEmail = String(rowValue(record, "email_secundario", "EMAIL SECUNDÁRIO") || "").trim();
  const phone = String(rowValue(record, "whatsapp", "WHATSAPP", "telefone") || "").trim();
  const noSend = skipFlag(rowValue(record, "nao_enviar", "não_enviar", "NÃO ENVIAR")) ? 1 : 0;
  const inserted = await db.execute({
    sql: "INSERT INTO missionarios (nome, cpf, email_principal, email_secundario, whatsapp, missao_id, situacao_ativo, nao_enviar_padrao) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
    args: [name, cpf, email, secondEmail || null, phone || null, missionId, noSend],
  });
  return { id:Number(inserted.lastInsertRowid), skip:noSend === 1 };
}

export default async function handler(req, res) {
  try {
    await ensureTables();
    const db = getClient();
    const query = req.query || Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams.entries());

    if (req.method === "GET") {
      let competenciaId = query.competencia_id ? Number(query.competencia_id) : null;
      if (!competenciaId) {
        const latest = await db.execute("SELECT id FROM competencias ORDER BY ano DESC, id DESC LIMIT 1");
        competenciaId = latest.rows.length ? Number(latest.rows[0].id) : null;
      }
      if (!competenciaId) return res.status(200).json({ competencia_id:null, total:0, contagens_status:{}, data:[] });
      const [rows, counts] = await Promise.all([
        db.execute({
          sql: `SELECT p.id, p.competencia_id, p.missionario_id, p.ordem_linha, m.nome, m.cpf, m.email_principal, m.email_secundario, m.whatsapp, m.nao_enviar_padrao, m.pis_nit,
            mi.nome_missao, mi.local_casa, p.valor_sustento, p.valor_ferias_outros, p.inss, p.despesas_medicas, p.irrf,
            (p.valor_sustento + p.valor_ferias_outros + p.inss + p.despesas_medicas) AS total_proventos,
            (p.inss + p.despesas_medicas + p.irrf) AS total_descontos,
            (p.valor_sustento + p.valor_ferias_outros - p.irrf) AS valor_liquido,
            p.caminho_pdf, p.status_envio, p.tentativas, p.codigo_erro, p.ultimo_erro, p.instrucao_resolucao, p.data_envio, p.data_assinatura
            FROM prebendas_mensais p JOIN missionarios m ON m.id = p.missionario_id LEFT JOIN missoes mi ON mi.id = m.missao_id
            WHERE p.competencia_id = ? ORDER BY p.ordem_linha ASC, m.nome COLLATE NOCASE ASC, p.id ASC`,
          args: [competenciaId],
        }),
        db.execute({ sql:"SELECT status_envio, COUNT(*) AS total FROM prebendas_mensais WHERE competencia_id = ? GROUP BY status_envio", args:[competenciaId] }),
      ]);
      const countsByStatus = Object.fromEntries(counts.rows.map((row) => [row.status_envio || "PENDENTE", Number(row.total)]));
      return res.status(200).json({ competencia_id:competenciaId, total:rows.rows.length, contagens_status:countsByStatus, data:rows.rows });
    }

    const body = getBody(req);
    if (req.method === "POST") {
      if (body && !Array.isArray(body) && body.action === "sync_planilha") {
        const competenciaId = Number(body.competencia_id);
        if (!Number.isSafeInteger(competenciaId) || competenciaId < 1) return res.status(400).json({ error: "competencia_id inválido." });
        const exists = await db.execute({ sql: "SELECT id FROM competencias WHERE id = ?", args: [competenciaId] });
        if (!exists.rows.length) return res.status(404).json({ error: "Competência não encontrada." });
        const tabName = String(body.aba || "Cálculo Prebenda").trim();
        const rows = await fetchSheetTabRows(tabName, body.url_planilha);
        const objs = rowsToObjects(rows, ["cpf", "nome", "sustento"]);
        const registros = objs.map((o) => ({
          ordem_linha: o._linha,
          cpf: pickField(o, "cpf"),
          nome: pickField(o, "nome", "missionario"),
          email_principal: pickField(o, "email", "email principal", "e-mail"),
          email_secundario: pickField(o, "email secundario"),
          whatsapp: pickField(o, "whatsapp", "telefone"),
          missao: pickField(o, "setor missao", "missao", "local casa"),
          pis_nit: pickField(o, "inscricao pis pasep nit", "pis pasep nit", "pis nit", "pis"),
          valor_sustento: pickField(o, "sustento pastoral", "total sustento pastoral", "sustento", "valor sustento"),
          valor_ferias_outros: pickField(o, "outros", "ferias outros"),
          inss: pickField(o, "inss a repassar", "inss 11", "inss"),
          despesas_medicas: pickField(o, "despesas medicas a repassar", "despesas medicas"),
          irrf: pickField(o, "irrf"),
          nao_enviar: pickField(o, "nao enviar"),
        })).filter((r) => normalizeCpf(r.cpf) && r.nome);
        // Carrega missões, missionários e itens já existentes da competência em 3 consultas (muito mais rápido no Turso!)
        const [allMissoes, allMissionarios, existingItems] = await Promise.all([
          db.execute("SELECT id, lower(nome_missao) AS nm, lower(local_casa) AS lc FROM missoes"),
          db.execute("SELECT id, cpf, nao_enviar_padrao FROM missionarios"),
          db.execute({ sql: "SELECT id, missionario_id FROM prebendas_mensais WHERE competencia_id = ?", args: [competenciaId] }),
        ]);
        const missaoMap = new Map();
        for (const m of allMissoes.rows) {
          if (m.nm) missaoMap.set(String(m.nm), Number(m.id));
          if (m.lc) missaoMap.set(String(m.lc), Number(m.id));
        }
        const missionarioMap = new Map(allMissionarios.rows.map((m) => [normalizeCpf(m.cpf), { id: Number(m.id), skip: Number(m.nao_enviar_padrao) === 1 }]));
        const existingMap = new Map(existingItems.rows.map((r) => [Number(r.missionario_id), Number(r.id)]));

        let inserted = 0; let updated = 0; let skipped = 0;
        const stmts = [];
        const presentMissionarioIds = new Set();
        for (const record of registros) {
          if (skipFlag(record.nao_enviar)) { skipped += 1; continue; }
          const cpf = normalizeCpf(record.cpf);
          if (!cpf) { skipped += 1; continue; }
          const missaoLabel = String(record.missao || "").trim();
          const missaoKey = missaoLabel.toLowerCase();
          let missionId = null;
          if (missaoKey) {
            missionId = missaoMap.get(missaoKey) || null;
            if (!missionId) {
              await db.execute({
                sql: "INSERT OR IGNORE INTO missoes (nome_missao, local_casa, pais, eh_fundo_missoes) VALUES (?, ?, 'Brasil', 0)",
                args: [missaoLabel, missaoLabel],
              });
              const foundM = await db.execute({
                sql: "SELECT id FROM missoes WHERE lower(trim(local_casa)) = lower(trim(?)) OR lower(trim(nome_missao)) = lower(trim(?)) LIMIT 1",
                args: [missaoLabel, missaoLabel],
              });
              if (foundM.rows.length) {
                missionId = Number(foundM.rows[0].id);
                missaoMap.set(missaoKey, missionId);
              }
            }
          }
          const pisVal = String(record.pis_nit || "").trim();
          let missionary = missionarioMap.get(cpf);
          if (!missionary) {
            const name = String(record.nome || "").trim();
            if (!name) { skipped += 1; continue; }
            const ins = await db.execute({
              sql: "INSERT INTO missionarios (nome, cpf, pis_nit, email_principal, email_secundario, whatsapp, missao_id, situacao_ativo, nao_enviar_padrao) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0)",
              args: [name, cpf, pisVal || null, String(record.email_principal || "").trim(), String(record.email_secundario || "").trim() || null, String(record.whatsapp || "").trim() || null, missionId],
            });
            missionary = { id: Number(ins.lastInsertRowid), skip: false };
            missionarioMap.set(cpf, missionary);
          } else {
            // Atualiza missão (LOCAL) e PIS/PASEP/NIT sempre que vierem preenchidos na aba Cálculo Prebenda
            if (missionId || pisVal) {
              stmts.push({
                sql: "UPDATE missionarios SET missao_id = COALESCE(?, missao_id), pis_nit = CASE WHEN ? != '' THEN ? ELSE pis_nit END WHERE id = ?",
                args: [missionId, pisVal, pisVal, missionary.id],
              });
            }
          }
          if (missionary.skip) { skipped += 1; continue; }
          presentMissionarioIds.add(missionary.id);
          const valorSustento = money(record.valor_sustento);
          const valorFerias = money(record.valor_ferias_outros);
          const inss = money(record.inss);
          const despMed = money(record.despesas_medicas);
          const irrf = money(record.irrf);
          const valorLiquido = valorSustento + valorFerias - irrf;
          const existingId = existingMap.get(missionary.id);
          if (existingId) {
            stmts.push({
              sql: "UPDATE prebendas_mensais SET ordem_linha=?, valor_sustento=?, valor_ferias_outros=?, inss=?, despesas_medicas=?, irrf=?, valor_liquido=? WHERE id=?",
              args: [record.ordem_linha, valorSustento, valorFerias, inss, despMed, irrf, valorLiquido, existingId],
            });
            updated += 1;
          } else {
            stmts.push({
              sql: "INSERT INTO prebendas_mensais (competencia_id, missionario_id, ordem_linha, valor_sustento, valor_ferias_outros, inss, despesas_medicas, irrf, valor_liquido, status_envio) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDENTE')",
              args: [competenciaId, missionary.id, record.ordem_linha, valorSustento, valorFerias, inss, despMed, irrf, valorLiquido],
            });
            inserted += 1;
          }
        }
        // Executa em lotes de 100 no Turso para ser ultra-rápido e não estourar timeout
        for (let i = 0; i < stmts.length; i += 100) {
          await db.batch(stmts.slice(i, i + 100), "write");
        }
        // Remove da fila APENAS itens ainda PENDENTE que não estão mais na aba Cálculo Prebenda
        // (nunca remove ENVIADO / AGUARDANDO_ASSINATURA / ASSINADO!)
        const pendingNow = await db.execute({
          sql: "SELECT id, missionario_id FROM prebendas_mensais WHERE competencia_id = ? AND status_envio = 'PENDENTE'",
          args: [competenciaId],
        });
        const removeIds = pendingNow.rows
          .filter((r) => !presentMissionarioIds.has(Number(r.missionario_id)))
          .map((r) => Number(r.id));
        if (removeIds.length) {
          const delStmts = removeIds.map((id) => ({
            sql: "DELETE FROM prebendas_mensais WHERE id = ? AND status_envio = 'PENDENTE'",
            args: [id],
          }));
          for (let i = 0; i < delStmts.length; i += 100) {
            await db.batch(delStmts.slice(i, i + 100), "write");
          }
        }
        return res.status(200).json({ competencia_id: competenciaId, aba: tabName, lidas: registros.length, inserted, updated, skipped, removidos: removeIds.length });
      }
      const payload = Array.isArray(body) ? { registros:body } : body;
      if (!payload || typeof payload !== "object" || !Array.isArray(payload.registros)) return res.status(400).json({ error:"Envie registros como array e informe competencia_id." });
      const competenciaId = Number(payload.competencia_id ?? payload.registros[0]?.competencia_id);
      if (!Number.isSafeInteger(competenciaId) || competenciaId < 1) return res.status(400).json({ error:"competencia_id inválido." });
      const exists = await db.execute({ sql:"SELECT id FROM competencias WHERE id = ?", args:[competenciaId] });
      if (!exists.rows.length) return res.status(404).json({ error:"Competência não encontrada." });
      let inserted = 0;
      let updated = 0;
      let skipped = 0;
      for (const record of payload.registros) {
        if (!record || typeof record !== "object" || skipFlag(rowValue(record, "nao_enviar", "não_enviar", "NÃO ENVIAR"))) { skipped += 1; continue; }
        const cpf = normalizeCpf(rowValue(record, "cpf", "CPF"));
        if (!cpf) { skipped += 1; continue; }
        const missionary = await findOrCreateMissionary(db, record, cpf);
        if (!missionary || missionary.skip) { skipped += 1; continue; }
        const sustainRaw = rowValue(record, "valor_sustento", "sustento", "SUSTENTO", "TOTAL SUSTENTO PASTORAL");
        const sustainIsInvalid = sustainRaw === undefined || sustainRaw === null || String(sustainRaw).trim() === "" || (typeof sustainRaw === "string" && /^#(?:VALUE!|REF!|N\/A|DIV\/0!|NAME\?|NUM!|NULL!)/i.test(sustainRaw.trim()));
        const componentSustain = ["repasse_coordenacao", "repasse_formacao", "repasse_alimentacao", "repasse_casal", "repasse_crianca"]
          .reduce((sum, key) => sum + money(record[key]), 0);
        const valorSustento = sustainIsInvalid ? componentSustain : money(sustainRaw);
        const values = {
          ordem_linha:rowValue(record, "ordem_linha", "linha", "line") ?? null,
          valor_sustento:valorSustento,
          valor_ferias_outros:money(rowValue(record, "valor_ferias_outros", "ferias_outros", "férias_outros", "OUTROS*", "FÉRIAS/OUTROS")),
          inss:money(rowValue(record, "inss", "INSS", "INSS 11%")),
          despesas_medicas:money(rowValue(record, "despesas_medicas", "despesas médicas", "DESPESAS MÉDICAS")),
          irrf:money(rowValue(record, "irrf", "IRRF")),
          caminho_pdf:rowValue(record, "caminho_pdf", "caminho_ou_url_pdf", "pdf") || null,
        };
        const valorLiquido = values.valor_sustento + values.valor_ferias_outros - values.irrf;
        const existingItem = await db.execute({ sql:"SELECT id FROM prebendas_mensais WHERE competencia_id = ? AND missionario_id = ? LIMIT 1", args:[competenciaId, missionary.id] });
        if (existingItem.rows.length) {
          await db.execute({
            sql:"UPDATE prebendas_mensais SET ordem_linha=?, valor_sustento=?, valor_ferias_outros=?, inss=?, despesas_medicas=?, irrf=?, valor_liquido=?, caminho_pdf=?, status_envio='PENDENTE', tentativas=0, codigo_erro=NULL, ultimo_erro=NULL, instrucao_resolucao=NULL WHERE id=?",
            args:[values.ordem_linha, values.valor_sustento, values.valor_ferias_outros, values.inss, values.despesas_medicas, values.irrf, valorLiquido, values.caminho_pdf, Number(existingItem.rows[0].id)],
          });
          updated += 1;
        } else {
          await db.execute({
            sql:"INSERT INTO prebendas_mensais (competencia_id, missionario_id, ordem_linha, valor_sustento, valor_ferias_outros, inss, despesas_medicas, irrf, valor_liquido, caminho_pdf, status_envio) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDENTE')",
            args:[competenciaId, missionary.id, values.ordem_linha, values.valor_sustento, values.valor_ferias_outros, values.inss, values.despesas_medicas, values.irrf, valorLiquido, values.caminho_pdf],
          });
          inserted += 1;
        }
      }
      return res.status(201).json({ competencia_id:competenciaId, inserted, updated, skipped });
    }

    if (req.method === "PUT") {
      if (!body || typeof body !== "object" || Array.isArray(body)) return res.status(400).json({ error:"Corpo JSON inválido." });
      if (body.action === "reprocessar_erros") {
        const competenciaId = Number(body.competencia_id);
        if (!Number.isSafeInteger(competenciaId) || competenciaId < 1) return res.status(400).json({ error:"competencia_id inválido." });
        const result = await db.execute({
          sql:"UPDATE prebendas_mensais SET status_envio='PENDENTE', tentativas=0, codigo_erro=NULL, ultimo_erro=NULL, instrucao_resolucao=NULL WHERE competencia_id=? AND status_envio='ERRO'",
          args:[competenciaId],
        });
        const updated = Number(result.rowsAffected);
        await db.execute({
          sql:"UPDATE controle_robo SET mensagem_status=? WHERE id=1 AND status!='RODANDO'",
          args:[updated ? `${updated} erro(s) reprocessado(s); fila pendente pronta para disparo manual.` : "Nenhum erro para reprocessar; a fila permanece disponível para disparo manual."],
        });
        return res.status(200).json({ updated });
      }
      if (body.action === "limpar_status") {
        const competenciaId = Number(body.competencia_id);
        if (!Number.isSafeInteger(competenciaId) || competenciaId < 1) return res.status(400).json({ error:"competencia_id inválido." });
        const result = await db.execute({
          sql:"UPDATE prebendas_mensais SET status_envio='PENDENTE', tentativas=0, codigo_erro=NULL, ultimo_erro=NULL, instrucao_resolucao=NULL, data_assinatura=NULL WHERE competencia_id=? AND status_envio IN ('AGUARDANDO_ASSINATURA', 'ENVIADO', 'ASSINADO', 'ERRO')",
          args:[competenciaId],
        });
        return res.status(200).json({ updated: Number(result.rowsAffected) });
      }
      const id = getId(req, body);
      if (!id) return res.status(400).json({ error:"Informe um id válido para atualizar a prebenda." });
      const allowed = ["status_envio", "ordem_linha", "valor_sustento", "valor_ferias_outros", "inss", "despesas_medicas", "irrf", "valor_liquido", "caminho_pdf", "tentativas", "codigo_erro", "ultimo_erro", "instrucao_resolucao"];
      const updates = allowed.filter((field) => body[field] !== undefined);
      if (!updates.length) return res.status(400).json({ error:"Nenhum campo permitido para atualizar." });
      const status = body.status_envio === undefined ? undefined : String(body.status_envio).toUpperCase();
      if (status !== undefined && !["PENDENTE", "CRIADO/BAIXADO", "ENVIADO", "AGUARDANDO_ASSINATURA", "ASSINADO", "RECUSADO", "CANCELADO", "ERRO"].includes(status)) return res.status(400).json({ error:"status_envio inválido." });
      if (status === "PENDENTE" && !updates.includes("tentativas")) updates.push("tentativas");
      const result = await db.execute({
        sql:`UPDATE prebendas_mensais SET ${updates.map((field) => `${field} = ?`).join(", ")} WHERE id = ?`,
        args:[...updates.map((field) => field === "status_envio" ? status : field === "tentativas" && status === "PENDENTE" ? 0 : body[field] === "" ? null : body[field]), id],
      });
      if (!Number(result.rowsAffected)) return res.status(404).json({ error:"Prebenda não encontrada." });
      return res.status(200).json({ id, updated:true });
    }

    if (req.method === "DELETE") {
      const id = getId(req, body || {});
      if (!id) return res.status(400).json({ error:"Informe um id válido para remover a prebenda." });
      const competenciaId = query.competencia_id ? Number(query.competencia_id) : body?.competencia_id;
      const result = competenciaId
        ? await db.execute({ sql:"DELETE FROM prebendas_mensais WHERE id = ? AND competencia_id = ?", args:[id, Number(competenciaId)] })
        : await db.execute({ sql:"DELETE FROM prebendas_mensais WHERE id = ?", args:[id] });
      if (!Number(result.rowsAffected)) return res.status(404).json({ error:"Prebenda não encontrada." });
      return res.status(200).json({ id, deleted:true });
    }

    res.setHeader("Allow", "GET, POST, PUT, DELETE");
    return res.status(405).json({ error:"Método não permitido." });
  } catch (error) {
    return sendError(res, error);
  }
}
