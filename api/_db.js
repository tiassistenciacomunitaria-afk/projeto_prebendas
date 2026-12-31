import { createClient } from "@libsql/client";

let client;
let schemaPromise;

function databaseUrl() {
  return process.env.TURSO_URL || process.env.TURSO_DATABASE_URL || "file:local.db";
}

export function getClient() {
  const url = databaseUrl();
  const authToken = url.startsWith("file:") ? undefined : (process.env.TURSO_TOKEN || process.env.TURSO_AUTH_TOKEN);
  client ??= createClient({ url, authToken:authToken || undefined });
  return client;
}

export async function ensureTables() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const db = getClient();
      if (databaseUrl().startsWith("file:")) await db.execute("PRAGMA foreign_keys = ON");
      await db.batch([
        `CREATE TABLE IF NOT EXISTS missoes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          nome_missao TEXT NOT NULL,
          local_casa TEXT UNIQUE NOT NULL,
          pais TEXT DEFAULT 'Brasil',
          eh_fundo_missoes INTEGER DEFAULT 0,
          criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS missionarios (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          nome TEXT NOT NULL,
          cpf TEXT UNIQUE NOT NULL,
          pis_nit TEXT,
          nacionalidade TEXT,
          naturalidade TEXT,
          data_nascimento TEXT,
          sexo TEXT,
          estado_civil TEXT,
          qtd_filhos INTEGER DEFAULT 0,
          email_principal TEXT NOT NULL,
          email_secundario TEXT,
          whatsapp TEXT,
          missao_id INTEGER REFERENCES missoes(id),
          situacao_ativo INTEGER DEFAULT 1,
          nao_enviar_padrao INTEGER DEFAULT 0,
          criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS competencias (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          mes TEXT NOT NULL,
          ano INTEGER NOT NULL,
          data_recibo TEXT,
          clicksign_folder_url TEXT,
          email_observador TEXT,
          assunto_email TEXT,
          mensagem_email TEXT,
          status TEXT DEFAULT 'ABERTA',
          criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS prebendas_mensais (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          competencia_id INTEGER REFERENCES competencias(id),
          missionario_id INTEGER REFERENCES missionarios(id),
          ordem_linha INTEGER,
          valor_sustento REAL DEFAULT 0,
          valor_ferias_outros REAL DEFAULT 0,
          inss REAL DEFAULT 0,
          despesas_medicas REAL DEFAULT 0,
          irrf REAL DEFAULT 0,
          valor_liquido REAL DEFAULT 0,
          caminho_pdf TEXT,
          status_envio TEXT DEFAULT 'PENDENTE',
          tentativas INTEGER DEFAULT 0,
          clicksign_envelope_id TEXT,
          codigo_erro TEXT,
          ultimo_erro TEXT,
          instrucao_resolucao TEXT,
          data_envio TIMESTAMP,
          data_assinatura TIMESTAMP,
          criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS contratos (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ordem_linha INTEGER,
          nome TEXT NOT NULL,
          cpf TEXT,
          email TEXT NOT NULL,
          email_secundario TEXT,
          whatsapp TEXT,
          caminho_ou_url_pdf TEXT,
          status TEXT DEFAULT 'PENDENTE',
          tentativas INTEGER DEFAULT 0,
          ultimo_erro TEXT,
          instrucao_resolucao TEXT,
          data_envio TIMESTAMP,
          data_assinatura TIMESTAMP,
          criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS controle_robo (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          ativo INTEGER DEFAULT 0,
          parar_na_linha INTEGER DEFAULT NULL,
          modo_erro TEXT DEFAULT 'CONTINUAR',
          status TEXT DEFAULT 'PAUSADO',
          competencia_id INTEGER,
          parar_ate_linha INTEGER,
          continuar_no_erro INTEGER DEFAULT 1,
          modo_visivel INTEGER DEFAULT 1,
          acao_pendente TEXT,
          mensagem_status TEXT,
          cadastrar_novo_signatario INTEGER DEFAULT 1,
          atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        "INSERT OR IGNORE INTO controle_robo (id, ativo) VALUES (1, 0)",
      ], "write");
      await ensureColumn(db, "prebendas_mensais", "clicksign_envelope_id", "TEXT");
      await ensureColumn(db, "competencias", "email_observador", "TEXT");
      await ensureColumn(db, "controle_robo", "modo_visivel", "INTEGER DEFAULT 1");
      await ensureColumn(db, "controle_robo", "acao_pendente", "TEXT");
      await ensureColumn(db, "controle_robo", "status", "TEXT DEFAULT 'PAUSADO'");
      await ensureColumn(db, "controle_robo", "competencia_id", "INTEGER");
      await ensureColumn(db, "controle_robo", "parar_ate_linha", "INTEGER");
      await ensureColumn(db, "controle_robo", "continuar_no_erro", "INTEGER DEFAULT 1");
      await ensureColumn(db, "controle_robo", "mensagem_status", "TEXT");
      await ensureColumn(db, "controle_robo", "cadastrar_novo_signatario", "INTEGER DEFAULT 1");
      await ensureColumn(db, "controle_robo", "ultima_sync_em", "TEXT");
      await ensureColumn(db, "controle_robo", "ultima_sync_resumo", "TEXT");
      await ensureColumn(db, "controle_robo", "ultimo_envio_em", "TEXT");
      await ensureColumn(db, "controle_robo", "ultimo_envio_resumo", "TEXT");
      await db.batch([
        `CREATE TABLE IF NOT EXISTS missoes_grupos (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          nome TEXT UNIQUE NOT NULL,
          criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `INSERT OR IGNORE INTO missoes_grupos (nome) VALUES ('Diaconia')`,
        `CREATE TABLE IF NOT EXISTS previdencia_config (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          competencia TEXT UNIQUE NOT NULL,
          valor_unitario REAL NOT NULL DEFAULT 195.0,
          dia_vencimento_padrao INTEGER NOT NULL DEFAULT 20,
          email_contato TEXT NOT NULL DEFAULT 'administrativocomunitaria@comshalom.org',
          atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        `CREATE TABLE IF NOT EXISTS previdencia_cobrancas (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          competencia TEXT NOT NULL,
          missao_id INTEGER NOT NULL REFERENCES missoes(id),
          codigo_referencia TEXT UNIQUE NOT NULL,
          qtd_missionarios INTEGER NOT NULL DEFAULT 0,
          valor_unitario REAL NOT NULL DEFAULT 195.0,
          valor_total REAL NOT NULL DEFAULT 0,
          data_vencimento TEXT NOT NULL,
          link_fatura TEXT,
          status_pagamento TEXT NOT NULL DEFAULT 'PENDENTE',
          origem_status TEXT NOT NULL DEFAULT 'SISTEMA',
          data_envio_email TEXT,
          gmail_thread_id TEXT,
          data_comprovante TEXT,
          obs_comprovante TEXT,
          data_pagamento TEXT,
          alerta_d5_em TEXT,
          alerta_d0_em TEXT,
          alerta_vencido_em TEXT,
          criado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          atualizado_em TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(competencia, missao_id)
        )`,
      ], "write");
      await ensureColumn(db, "missoes", "grupo_id", "INTEGER");
      await ensureColumn(db, "missoes", "nome", "TEXT");
      await ensureColumn(db, "missoes", "email_cobranca", "TEXT");
      await ensureColumn(db, "missoes", "qtd_missionarios_padrao", "INTEGER DEFAULT 0");
      await ensureColumn(db, "missoes", "ativo", "INTEGER DEFAULT 1");
      await db.execute("UPDATE controle_robo SET status = CASE WHEN ativo = 1 THEN 'RODANDO' ELSE 'PAUSADO' END WHERE status IS NULL OR status = '' OR (status = 'PAUSADO' AND ativo = 1)");
    })().catch((error) => {
      schemaPromise = undefined;
      throw error;
    });
  }
  await schemaPromise;
}

async function ensureColumn(db, table, column, definition) {
  const result = await db.execute(`PRAGMA table_info(${table})`);
  if (!result.rows.some((row) => row.name === column)) {
    await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function sendError(res, error) {
  console.error("API request failed:", error?.name || "Error");
  const message = error instanceof Error ? error.message : "Erro interno do servidor.";
  return res.status(500).json({ error: message });
}

export function getBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try { return JSON.parse(req.body); } catch { return null; }
  }
  return null;
}

export function getId(req, body = {}) {
  const id = req.query?.id ?? new URL(req.url || "/", "http://localhost").searchParams.get("id") ?? body.id;
  const parsed = Number(id);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}
