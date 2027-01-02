/**
 * Google Apps Script — Integração PRIVADA Planilha de Prebendas (Folha em Dia)
 *
 * Vantagem: a planilha continua 100% PRIVADA (NÃO precisa compartilhar com "Qualquer pessoa").
 * O script roda com a sua permissão de dono e exige o token secreto em toda chamada.
 *
 * Como instalar (1 vez só):
 * 1. Abra a planilha Google de Prebendas -> Extensões -> Apps Script
 * 2. Apague o código padrão e cole todo este arquivo
 * 3. Vá em Configurações do projeto (engrenagem à esquerda) -> Propriedades do script -> adicione:
 *      PLANILHA_WEBHOOK_TOKEN = (uma senha forte que VOCÊ inventar; coloque a mesma no .env, Vercel e GitHub Secrets)
 * 4. Clique em Implantar -> Nova implantação -> App da Web:
 *      - Executar como: Eu
 *      - Quem tem acesso: Qualquer pessoa
 * 5. Copie a URL gerada (termina em /exec) e salve como APPS_SCRIPT_PLANILHA_URL no .env, Vercel e GitHub Secrets.
 */

const ABA_VALIDACAO = "Validação de assinatura";
const ABA_CADASTRO = "Cadastro de Pessoas";

function doPost(e) {
  try {
    const payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    const expectedToken = PropertiesService.getScriptProperties().getProperty("PLANILHA_WEBHOOK_TOKEN") || "";
    if (!expectedToken || String(payload.token || "") !== expectedToken) {
      return jsonOut({ ok: false, error: "Token inválido." });
    }

    if (payload.action === "ler_aba") {
      return jsonOut(lerAba(payload));
    }
    if (payload.action === "marcar_enviado") {
      return jsonOut(marcarEnviado(payload));
    }

    return jsonOut({ ok: false, error: "Ação desconhecida." });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function normalizeCpf(value) {
  const d = String(value || "").replace(/\D/g, "");
  return d ? ("00000000000" + d).slice(-11) : "";
}

function lerAba(payload) {
  const nomeAba = String(payload.aba || "").trim();
  if (!nomeAba) return { ok: false, error: "Informe o nome da aba." };
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(nomeAba);
  if (!sheet) return { ok: false, error: 'Aba "' + nomeAba + '" não encontrada na planilha.' };
  const values = sheet.getDataRange().getDisplayValues();
  return { ok: true, aba: nomeAba, rows: values };
}

function marcarEnviado(payload) {
  const nome = String(payload.nome || "").trim();
  const cpf = normalizeCpf(payload.cpf);
  if (!nome && !cpf) return { ok: false, error: "Informe nome ou CPF." };

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const result = { ok: true, validacao_ok: false, cadastro_ok: false };

  // 1) Aba "Validação de assinatura": escreve Nome na coluna I e CPF na coluna A
  const valSheet = ss.getSheetByName(ABA_VALIDACAO);
  if (valSheet) {
    const lastRow = Math.max(valSheet.getLastRow(), 2);
    const colI = valSheet.getRange(2, 9, lastRow - 1, 1).getValues();
    let targetRow = colI.findIndex((r) => !String(r[0] || "").trim());
    if (targetRow === -1) targetRow = colI.length;
    const excelRow = targetRow + 2;

    if (nome) {
      const alreadyI = colI.some((r) => String(r[0] || "").trim().toLowerCase() === nome.toLowerCase());
      if (!alreadyI) {
        valSheet.getRange(excelRow, 9).setValue(nome);
      }
    }

    if (cpf) {
      const colA = valSheet.getRange(2, 1, lastRow - 1, 1).getValues();
      const alreadyA = colA.some((r) => normalizeCpf(r[0]) === cpf);
      if (!alreadyA) {
        let freeA = colA.findIndex((r) => !String(r[0] || "").trim());
        if (freeA === -1) freeA = colA.length;
        valSheet.getRange(freeA + 2, 1).setValue(cpf);
      }
    }
    result.validacao_ok = true;
  }

  // 2) Aba "Cadastro de Pessoas": acha cabeçalho (linha 1..10), localiza CPF e marca o checkbox ENVIADO como true
  const cadSheet = ss.getSheetByName(ABA_CADASTRO) || ss.getSheetByName("Cadastro de Pessoa");
  if (cadSheet && cpf) {
    const data = cadSheet.getDataRange().getValues();
    let headerIdx = -1;
    let cpfCol = -1;
    let statusCol = -1;
    for (let hRow = 0; hRow < Math.min(data.length, 10); hRow += 1) {
      const headers = data[hRow].map((h) => String(h || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim());
      const cIdx = headers.findIndex((h) => h === "cpf" || h.includes("cpf"));
      const sIdx = headers.findIndex((h) => h.startsWith("enviado"));
      if (cIdx !== -1 && sIdx !== -1) {
        headerIdx = hRow;
        cpfCol = cIdx;
        statusCol = sIdx;
        break;
      }
    }
    if (headerIdx !== -1) {
      for (let r = headerIdx + 1; r < data.length; r += 1) {
        if (normalizeCpf(data[r][cpfCol]) === cpf) {
          const cell = cadSheet.getRange(r + 1, statusCol + 1);
          const curVal = cell.getValue();
          cell.setValue(typeof curVal === "boolean" ? true : "ENVIADO");
          result.cadastro_ok = true;
          break;
        }
      }
    }
  }

  return result;
}
