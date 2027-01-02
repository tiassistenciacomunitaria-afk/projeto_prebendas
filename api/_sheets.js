// Helper para leitura (CSV via URL_PLANILHA) e escrita (via Google Apps Script APPS_SCRIPT_PLANILHA_URL)

export function extractSpreadsheetId(rawUrlOrId) {
  const raw = String(rawUrlOrId || process.env.URL_PLANILHA || "").trim();
  if (!raw) return null;
  const match = raw.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(raw)) return raw;
  return null;
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const src = String(text || "").replace(/^\uFEFF/, "");

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export async function fetchSheetTabRows(tabName, rawUrlOrId) {
  // Preferência 1 (100% privada): ler via Google Apps Script autenticado por token
  const scriptUrl = String(process.env.APPS_SCRIPT_PLANILHA_URL || "").trim();
  const scriptToken = String(process.env.PLANILHA_WEBHOOK_TOKEN || "").trim();
  if (scriptUrl && scriptToken) {
    const resp = await fetch(scriptUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: scriptToken, action: "ler_aba", aba: tabName }),
      redirect: "follow",
    });
    const text = await resp.text();
    let json = {};
    try { json = JSON.parse(text); } catch {
      throw new Error("O Apps Script retornou HTML em vez de JSON. Confira se a implantação está publicada como App da Web com 'Quem pode acessar: Qualquer pessoa' e se a URL no .env termina em /exec.");
    }
    if (!resp.ok || json.ok !== true) {
      throw new Error(json.error || `Falha ao ler a aba "${tabName}" via Apps Script (HTTP ${resp.status}).`);
    }
    return Array.isArray(json.rows) ? json.rows : [];
  }

  // Fallback: leitura direta via URL_PLANILHA (exige planilha compartilhada para leitura)
  const sheetId = extractSpreadsheetId(rawUrlOrId);
  if (!sheetId) {
    throw new Error("Configure APPS_SCRIPT_PLANILHA_URL + PLANILHA_WEBHOOK_TOKEN (recomendado, mantém a planilha privada) ou URL_PLANILHA.");
  }
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tabName)}`;
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`A planilha está privada (HTTP ${response.status}). Configure APPS_SCRIPT_PLANILHA_URL + PLANILHA_WEBHOOK_TOKEN no .env para ler e escrever com segurança sem tornar a planilha pública.`);
  }
  const csvText = await response.text();
  if (/^\s*<!doctype html/i.test(csvText) || /accounts\.google\.com/i.test(csvText)) {
    throw new Error(`A aba "${tabName}" retornou tela de login do Google. Configure APPS_SCRIPT_PLANILHA_URL + PLANILHA_WEBHOOK_TOKEN no .env para ler a planilha privada.`);
  }
  return parseCsv(csvText);
}

export function normHeader(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function findHeaderRowAndMap(rows, requiredKeywords = ["cpf"]) {
  for (let r = 0; r < Math.min(rows.length, 20); r += 1) {
    const headers = (rows[r] || []).map(normHeader);
    // Só aceita linha de cabeçalho se o texto da célula for curto (evita linhas de instrução)
    const hasRequired = requiredKeywords.every((kw) => headers.some((h) => h.length <= 45 && h.includes(kw)));
    if (hasRequired) {
      return { headerIndex: r, headers };
    }
  }
  return { headerIndex: 0, headers: (rows[0] || []).map(normHeader) };
}

export function rowsToObjects(rows, requiredKeywords = ["cpf"]) {
  if (!rows.length) return [];
  const { headerIndex, headers } = findHeaderRowAndMap(rows, requiredKeywords);
  const out = [];
  for (let r = headerIndex + 1; r < rows.length; r += 1) {
    const cols = rows[r];
    if (!cols || cols.every((c) => !String(c || "").trim())) continue;
    const obj = { _linha: r + 1 };
    headers.forEach((h, i) => {
      if (h && obj[h] === undefined) obj[h] = String(cols[i] ?? "").trim();
    });
    out.push(obj);
  }
  return out;
}

export function pickField(obj, ...candidates) {
  for (const cand of candidates) {
    const key = normHeader(cand);
    if (obj[key] !== undefined && obj[key] !== "") return obj[key];
    const partial = Object.keys(obj).find((k) => k.includes(key) && obj[k] !== "");
    if (partial) return obj[partial];
  }
  return "";
}

export function normalizeCpfDigits(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length > 0 && digits.length <= 11 ? digits.padStart(11, "0") : null;
}
