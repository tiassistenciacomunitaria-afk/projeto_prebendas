/**
 * Google Apps Script — Envio de Cobranças de Previdência + Detecção de Comprovantes
 *
 * Como configurar no Gmail corporativo (SEM SMTP / SEM Senha de App):
 * 1. Acesse https://script.google.com/ logado na conta corporativa.
 * 2. Crie um novo projeto e cole todo este código em Code.gs.
 * 3. Em "Configurações do projeto" → "Propriedades do script", adicione:
 *      - WEBHOOK_TOKEN: mesmo valor de PREVIDENCIA_WEBHOOK_TOKEN (Vercel / .env)
 *      - WEBHOOK_URL: https://SEU-DOMINIO.vercel.app/api/previdencia/webhook-comprovante
 * 4. Clique em "Implantar" → "Nova implantação" → Tipo: "App da Web"
 *      - Executar como: Eu
 *      - Quem pode acessar: Qualquer pessoa
 *    Copie a URL gerada e salve em APPS_SCRIPT_EMAIL_URL (Vercel / .env / GitHub Secrets).
 * 5. Em "Acionadores" (Triggers), crie um gatilho por tempo para `verificarComprovantes`
 *    (ex.: a cada 15 minutos ou a cada hora).
 */

var LABEL_PROCESSADO = "Prev-Processado";

function getProp_(name) {
  return PropertiesService.getScriptProperties().getProperty(name) || "";
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Recebe POST da API Node/Vercel para enviar e-mail com PDF anexado via GmailApp.
 * Payload esperado: { token, to, subject, body, htmlBody?, pdfBase64?, pdfFilename? }
 */
function doPost(e) {
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    var expectedToken = getProp_("WEBHOOK_TOKEN");
    if (!expectedToken || payload.token !== expectedToken) {
      return jsonOut_({ ok: false, error: "Token inválido." });
    }
    if (!payload.to || !payload.subject) {
      return jsonOut_({ ok: false, error: "Campos 'to' e 'subject' são obrigatórios." });
    }

    var options = {};
    if (payload.htmlBody) options.htmlBody = payload.htmlBody;
    if (payload.pdfBase64) {
      var bytes = Utilities.base64Decode(payload.pdfBase64);
      var filename = payload.pdfFilename || "cobranca-previdencia.pdf";
      options.attachments = [Utilities.newBlob(bytes, "application/pdf", filename)];
    }

    GmailApp.sendEmail(payload.to, payload.subject, payload.body || "", options);

    // Tenta localizar o threadId recém-criado para rastreamento
    var threadId = null;
    try {
      var threads = GmailApp.search('subject:"' + payload.subject.replace(/"/g, "") + '"', 0, 1);
      if (threads.length > 0) threadId = threads[0].getId();
    } catch (_) {}

    return jsonOut_({ ok: true, threadId: threadId });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message || err) });
  }
}

/**
 * Varre conversas com [PREV- ainda sem o label Prev-Processado que tenham resposta
 * com anexo ou palavras de pagamento e notifica o webhook da Vercel.
 */
function verificarComprovantes() {
  var webhookUrl = getProp_("WEBHOOK_URL");
  var token = getProp_("WEBHOOK_TOKEN");
  if (!webhookUrl || !token) return;

  var label = GmailApp.getUserLabelByName(LABEL_PROCESSADO) || GmailApp.createLabel(LABEL_PROCESSADO);
  var query = '"[PREV-" -label:' + LABEL_PROCESSADO;
  var threads = GmailApp.search(query, 0, 30);
  var keywords = /(comprovante|pix|pago|pagamento|transfer[eê]ncia|recibo|anexo|segue)/i;

  for (var i = 0; i < threads.length; i++) {
    var thread = threads[i];
    var msgs = thread.getMessages();
    if (msgs.length < 2) continue; // precisa ter resposta além do envio original

    var last = msgs[msgs.length - 1];
    var subject = thread.getFirstMessageSubject() || "";
    var match = subject.match(/\[(PREV-\d{4}-\d{2}-M\d+)\]/i);
    if (!match) continue;

    var bodyText = last.getPlainBody() || "";
    var attachments = last.getAttachments() || [];
    var temAnexo = attachments.length > 0;
    if (!temAnexo && !keywords.test(bodyText)) continue;

    var payload = {
      codigo_referencia: match[1].toUpperCase(),
      remetente: last.getFrom() || "",
      assunto: subject,
      data: last.getDate().toISOString(),
      tem_anexo: temAnexo,
      resumo: bodyText.slice(0, 240).trim(),
    };

    try {
      var res = UrlFetchApp.fetch(webhookUrl, {
        method: "post",
        contentType: "application/json",
        headers: { "x-webhook-token": token },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true,
      });
      if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
        thread.addLabel(label);
      }
    } catch (_) {}
  }
}
