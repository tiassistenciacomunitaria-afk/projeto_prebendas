# Mini-extensão Chrome — Sessão Clicksign → R2

Permite que qualquer pessoa da equipe atualize a sessão da Clicksign para os robôs com **1 clique**, direto do Chrome normal (**sem instalar Python e sem rodar `.bat`**).

## Como instalar (leva 30 segundos, só uma vez por PC)

1. Abra o Google Chrome e digite na barra de endereço: `chrome://extensions`
2. Ative a chave **Modo do desenvolvedor** (canto superior direito).
3. Clique em **Carregar sem compactação** (Load unpacked).
4. Selecione esta pasta: `extensao-clicksign-sessao`.

## Como usar no dia a dia

1. Faça login normalmente em `https://app.clicksign.com` nesse Chrome.
2. Clique no ícone da extensão **Prebendas - Sessão Clicksign** (barra superior do Chrome).
3. Confira a URL do painel na Vercel (fica salva automaticamente).
4. Clique em **Enviar sessão para o painel**.
5. Pronto! Os cookies vão direto para o Cloudflare R2 e o painel já mostra **Sessão Clicksign (R2)** em verde.

> **Segurança:** a extensão lê apenas cookies do domínio `clicksign.com` e envia somente para a URL do seu painel em `/api/controle`.
