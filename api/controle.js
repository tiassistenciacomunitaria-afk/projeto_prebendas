import { S3Client, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { ensureTables, getBody, getClient, sendError } from "./_db.js";
import { iniciarWorker } from "./_worker-runner.js";

const DEFAULT_SESSION_KEY = "sessao/clicksign_storage_state.json";
let cachedSessionMeta = null;
let cachedSessionMetaAt = 0;

function r2Configured() {
  return ["R2_ENDPOINT", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]
    .every((name) => String(process.env[name] || "").trim().length > 0);
}

let cachedR2Client = null;
function getR2Client() {
  if (!cachedR2Client) {
    cachedR2Client = new S3Client({
      region: "auto",
      endpoint: String(process.env.R2_ENDPOINT || "").trim(),
      credentials: {
        accessKeyId: String(process.env.R2_ACCESS_KEY_ID || "").trim(),
        secretAccessKey: String(process.env.R2_SECRET_ACCESS_KEY || "").trim(),
      },
    });
  }
  return cachedR2Client;
}

function getSessionKey() {
  return String(process.env.CLICKSIGN_R2_SESSION_KEY || DEFAULT_SESSION_KEY).trim().replace(/^\/+/, "");
}

async function getClicksignSessionStatus(force = false) {
  if (!r2Configured()) return { configurada: false, r2_ativo: false, atualizada_em: null, idade_horas: null };
  const now = Date.now();
  if (!force && cachedSessionMeta && (now - cachedSessionMetaAt) < 30_000) return cachedSessionMeta;
  try {
    const head = await getR2Client().send(new HeadObjectCommand({
      Bucket: String(process.env.R2_BUCKET || "").trim(),
      Key: getSessionKey(),
    }));
    const lastMod = head.LastModified ? new Date(head.LastModified) : null;
    const idadeHoras = lastMod ? Math.round(((now - lastMod.getTime()) / 3_600_000) * 10) / 10 : null;
    cachedSessionMeta = {
      configurada: true,
      r2_ativo: true,
      atualizada_em: lastMod ? lastMod.toISOString() : null,
      idade_horas: idadeHoras,
    };
  } catch {
    cachedSessionMeta = { configurada: false, r2_ativo: true, atualizada_em: null, idade_horas: null };
  }
  cachedSessionMetaAt = now;
  return cachedSessionMeta;
}

async function saveClicksignSessionToR2(rawState) {
  if (!r2Configured()) throw new Error("Credenciais R2_* não configuradas no ambiente.");
  let parsed = rawState;
  if (typeof rawState === "string") {
    try { parsed = JSON.parse(rawState); } catch { throw new Error("JSON inválido. Envie o conteúdo do storage_state_clicksign.json."); }
  }
  const cookies = Array.isArray(parsed?.cookies)
    ? parsed.cookies.filter((c) => String(c?.domain || "").toLowerCase().includes("clicksign"))
    : [];
  if (!cookies.length) {
    throw new Error("Nenhum cookie da Clicksign encontrado no JSON enviado.");
  }
  const filtered = { cookies, origins: [] };
  await getR2Client().send(new PutObjectCommand({
    Bucket: String(process.env.R2_BUCKET || "").trim(),
    Key: getSessionKey(),
    Body: JSON.stringify(filtered),
    ContentType: "application/json",
  }));
  const status = await getClicksignSessionStatus(true);
  return { cookies_salvos: cookies.length, sessao_clicksign: status };
}

export default async function handler(req, res) {
  try {
    await ensureTables();
    const db = getClient();

    if (req.method === "GET") {
      const [result, sessao_clicksign] = await Promise.all([
        db.execute("SELECT ativo, parar_na_linha, parar_ate_linha, modo_erro, continuar_no_erro, modo_visivel, cadastrar_novo_signatario, status, competencia_id, acao_pendente, mensagem_status, ultima_sync_em, ultima_sync_resumo, ultimo_envio_em, ultimo_envio_resumo FROM controle_robo WHERE id = 1"),
        getClicksignSessionStatus(false),
      ]);
      const base = result.rows[0] || { ativo:0, parar_na_linha:null, parar_ate_linha:null, modo_erro:"CONTINUAR", continuar_no_erro:1, modo_visivel:1, cadastrar_novo_signatario:1, status:"PAUSADO", competencia_id:null, acao_pendente:null, mensagem_status:null, ultima_sync_em:null, ultima_sync_resumo:null, ultimo_envio_em:null, ultimo_envio_resumo:null };
      return res.status(200).json({ ...base, sessao_clicksign });
    }

    if (req.method === "POST" || req.method === "PUT") {
      const body = getBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) return res.status(400).json({ error: "Corpo JSON inválido." });

      if (body.action === "upload_sessao_clicksign") {
        try {
          const uploaded = await saveClicksignSessionToR2(body.storage_state);
          return res.status(200).json({ ok: true, ...uploaded });
        } catch (err) {
          return res.status(400).json({ error: err?.message || "Não foi possível salvar a sessão Clicksign no R2." });
        }
      }

      if (body.action === "enviar_selecionados") {
        const cleanIds = Array.isArray(body.ids)
          ? [...new Set(body.ids.map((x) => Number(x)).filter((x) => Number.isSafeInteger(x) && x > 0))]
          : [];
        if (!cleanIds.length) return res.status(400).json({ error: "Selecione pelo menos 1 recibo." });
        const compId = body.competencia_id ? Number(body.competencia_id) : null;
        const placeholders = cleanIds.map(() => "?").join(",");
        await db.execute({
          sql: `UPDATE prebendas_mensais SET status_envio='PENDENTE', tentativas=0, codigo_erro=NULL, ultimo_erro=NULL, instrucao_resolucao=NULL WHERE id IN (${placeholders})`,
          args: cleanIds,
        });
        await db.execute({
          sql: "UPDATE controle_robo SET ativo=1, status='RODANDO', competencia_id=COALESCE(?, competencia_id), mensagem_status=?, atualizado_em=CURRENT_TIMESTAMP WHERE id=1",
          args: [compId, `Disparando ${cleanIds.length} recibo(s) selecionado(s)...`],
        });
        const worker = await iniciarWorker("--enviar", { somente_ids: cleanIds.join(",") });
        return res.status(200).json({ ok: true, total_selecionados: cleanIds.length, worker });
      }

      const currentResult = await db.execute("SELECT ativo, parar_na_linha, parar_ate_linha, modo_erro, continuar_no_erro, modo_visivel, cadastrar_novo_signatario, status, competencia_id, mensagem_status FROM controle_robo WHERE id = 1");
      const current = currentResult.rows[0] || { ativo:0, parar_na_linha:null, parar_ate_linha:null, modo_erro:"CONTINUAR", continuar_no_erro:1, modo_visivel:1, cadastrar_novo_signatario:1, status:"PAUSADO", competencia_id:null, mensagem_status:null };
      const activeValue = body.ativo ?? body.active;
      const lineValue = body.parar_ate_linha !== undefined ? body.parar_ate_linha : body.parar_na_linha !== undefined ? body.parar_na_linha : body.stopLine;
      const modeValue = body.modo_erro ?? body.failureMode;
      const ativo = activeValue === undefined ? Number(current.ativo) : (activeValue === true || Number(activeValue) === 1 ? 1 : 0);
      let pararNaLinha = lineValue === undefined ? current.parar_na_linha : lineValue;
      if (pararNaLinha !== null && pararNaLinha !== "") {
        pararNaLinha = Number(pararNaLinha);
        if (!Number.isSafeInteger(pararNaLinha) || pararNaLinha < 1) return res.status(400).json({ error: "parar_na_linha deve ser um inteiro positivo ou null." });
      } else pararNaLinha = null;
      const rawMode = modeValue ?? current.modo_erro;
      const modoErro = String(rawMode).toUpperCase() === "PARAR" || rawMode === "stop" ? "PARAR" : String(rawMode).toUpperCase() === "CONTINUAR" || rawMode === "continue" ? "CONTINUAR" : null;
      if (!modoErro) return res.status(400).json({ error: "modo_erro deve ser CONTINUAR ou PARAR." });
      const status = body.status === undefined ? activeValue === undefined ? current.status || (ativo ? "RODANDO" : "PAUSADO") : (ativo ? "RODANDO" : "PAUSADO") : String(body.status).toUpperCase();
      if (!["RODANDO", "PAUSADO", "PARADO", "OFFLINE"].includes(status)) return res.status(400).json({ error:"status de controle inválido." });
      const visibleValue = body.modo_visivel === undefined ? Number(current.modo_visivel ?? 1) : Number(body.modo_visivel);
      if (![0, 1].includes(visibleValue)) return res.status(400).json({ error:"modo_visivel deve ser 0 ou 1." });
      const autoCreateValue = body.cadastrar_novo_signatario === undefined ? Number(current.cadastrar_novo_signatario ?? 1) : Number(body.cadastrar_novo_signatario);
      if (![0, 1].includes(autoCreateValue)) return res.status(400).json({ error:"cadastrar_novo_signatario deve ser 0 ou 1." });
      const continueOnError = body.continuar_no_erro === undefined ? (body.modo_erro === undefined ? Number(current.continuar_no_erro ?? (modoErro === "CONTINUAR" ? 1 : 0)) : (modoErro === "CONTINUAR" ? 1 : 0)) : (body.continuar_no_erro === true || Number(body.continuar_no_erro) === 1 ? 1 : 0);
      const competencyValue = body.competencia_id === undefined ? current.competencia_id : body.competencia_id;
      const competenciaId = competencyValue === null || competencyValue === "" ? null : Number(competencyValue);
      if (competenciaId !== null && (!Number.isSafeInteger(competenciaId) || competenciaId < 1)) return res.status(400).json({ error:"competencia_id inválido." });
      const mensagemStatus = activeValue !== undefined
        ? (status === "RODANDO" ? "Robô acionado automaticamente; aguardando o worker local." : "Robô pausado pelo operador.")
        : current.mensagem_status || null;
      await db.execute({
        sql: "UPDATE controle_robo SET ativo = ?, parar_na_linha = ?, parar_ate_linha = ?, modo_erro = ?, continuar_no_erro = ?, modo_visivel = ?, cadastrar_novo_signatario = ?, status = ?, competencia_id = ?, mensagem_status = ?, atualizado_em = CURRENT_TIMESTAMP WHERE id = 1",
        args: [ativo, pararNaLinha, pararNaLinha, modoErro, continueOnError, visibleValue, autoCreateValue, status, competenciaId, mensagemStatus],
      });
      const worker = status === "RODANDO" ? await iniciarWorker("--enviar") : null;
      return res.status(200).json({ ativo, parar_na_linha:pararNaLinha, parar_ate_linha:pararNaLinha, modo_erro:modoErro, continuar_no_erro:continueOnError, modo_visivel:visibleValue, cadastrar_novo_signatario:autoCreateValue, status, competencia_id:competenciaId, mensagem_status:mensagemStatus, worker });
    }

    res.setHeader("Allow", "GET, POST, PUT");
    return res.status(405).json({ error: "Método não permitido." });
  } catch (error) {
    return sendError(res, error);
  }
}
