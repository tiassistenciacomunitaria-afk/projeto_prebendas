# Documentação Completa — Sistema Folha em Dia (Prebendas & Controle de Missões)

> **Público-alvo:** Equipe de Assistência Comunitária, responsáveis pela planilha de Prebendas e liderança administrativa.

---

## 1. Visão Geral

O **Folha em Dia** automatiza e centraliza duas rotinas mensais:

1. **Gestão de Prebendas (Clicksign):**
   - Lê os dados diretamente da planilha privada do Google Sheets (`Cálculo Prebenda` e `Cadastro de Pessoas`).
   - Gera automaticamente os PDFs no **modelo oficial autorizado** (`RECIBO DE PREBENDA`).
   - Envia os recibos em lotes na Clicksign **direto para a pasta da competência** (ex.: `08.Agosto-2026`), com lembretes automáticos configurados para **a cada 14 dias**.
   - Marca automaticamente o envio na planilha (`Validação de assinatura` + checkbox `ENVIADO` em `Cadastro de Pessoas`).
   - Sincroniza os status (`Aguardando assinatura`, `Assinado`, `Erro`) filtrando **exclusivamente** pela competência selecionada (ex.: `agosto 2026`), sem nunca misturar meses anteriores.
   - Permite baixar todos os PDFs do mês em um único arquivo **ZIP**.

2. **Controle de Missões (Previdência Social):**
   - Cadastro totalmente separado do Cadastro Geral (hierarquia: Grupo `Diaconia` → Missões/Setores com quantidade de missionários).
   - Valor unitário configurável por competência (ex.: transição de R$ 180,00 para R$ 195,00), recalculando apenas cobranças em aberto.
   - Geração de PDF no padrão Conta Azul, envio por e-mail corporativo via Google Apps Script (sem SMTP/senhas), detecção automática de comprovantes e régua de alertas (`D-5`, `D-0`, `Vencido`).

---

## 2. Arquitetura (100% em Nuvem e Custo Zero)

| Camada | Serviço | Função |
| :--- | :--- | :--- |
| **Painel Web / APIs** | Vercel | Interface de gestão, geração de PDFs em memória e acionamento dos robôs |
| **Banco de Dados** | Turso (libSQL) | Guarda competências, fila de recibos, cadastros, histórico dos robôs e módulo de Previdência |
| **Armazenamento de PDFs** | Cloudflare R2 (privado) | Guarda os PDFs das competências (~3 KB/PDF) e os cookies isolados da sessão Clicksign |
| **Automação (Robôs 1 e 2)** | GitHub Actions (repo privado) | Executa o Playwright/Chromium em nuvem para enviar recibos em lote (`--enviar`) e sincronizar status (`--sincronizar`) |
| **Integração com Planilha** | Google Apps Script | Lê e escreve na planilha Google **mantendo-a 100% privada**, protegida por token secreto |
| **Renovação de Sessão** | Mini-extensão Chrome própria | Envia os cookies da Clicksign para o R2 em 1 clique, sem Python nem terminal |

> **Resiliência:** se faltar energia ou cair a internet no escritório, **nada para** — tanto os robôs quanto os PDFs rodam 100% na nuvem. Cada item é gravado individualmente no Turso (`Aguardando assinatura`), garantindo que um lote retomado **nunca reenvie duplicado**.

---

## 3. Segurança e Privacidade dos Dados

### Onde ficam as credenciais?
**Nenhuma senha, token ou dado pessoal fica salvo no código ou no GitHub.** Todas as credenciais ficam exclusivamente em cofres privados de variáveis de ambiente:
- **Local:** arquivo `.env` (bloqueado pelo `.gitignore`, nunca versionado).
- **Produção (Painel):** *Vercel → Settings → Environment Variables*.
- **Produção (Robôs):** *GitHub → Settings → Secrets and variables → Actions*.

Variáveis utilizadas:
- `TURSO_URL`, `TURSO_TOKEN` (acesso ao banco privado)
- `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` (bucket privado Cloudflare R2)
- `CLICKSIGN_URL`, `CLICKSIGN_EMAIL`, `CLICKSIGN_PASSWORD`, `CLICKSIGN_ACCOUNT_ID`, `CLICKSIGN_ACCOUNT_NAME`
- `APPS_SCRIPT_PLANILHA_URL`, `PLANILHA_WEBHOOK_TOKEN` (comunicação privada com a planilha Google)
- `GITHUB_TOKEN` (fine-grained token restrito apenas ao repositório `projeto_prebendas`, permissão `Actions: Read and write`)

### Planilha Google 100% Privada
- A planilha **não** precisa ser compartilhada como *"Qualquer pessoa com o link"*.
- O arquivo `PrebendasApi.gs` roda **dentro da própria planilha**, autenticado com a conta dona (`Executar como: Eu`).
- Toda leitura e escrita exige o segredo `PLANILHA_WEBHOOK_TOKEN` armazenado nas **Propriedades do Script** do Google. Sem esse token, qualquer chamada é recusada.

### Bucket Cloudflare R2 e Sessão Clicksign
- O bucket é **privado** com criptografia em repouso.
- A sessão Clicksign salva pela mini-extensão contém **apenas cookies do domínio `clicksign.com`** (`origins: []`).
- O painel exibe contagem regressiva para renovação da sessão (limite padrão da Clicksign: 6 horas).

### Resultado da Varredura de Segurança no GitHub (02/01/2027)
Foram verificados todos os arquivos rastreados pelo Git no repositório:
- `.env` versionado: **NENHUM** *(apenas `.env.example`, sem valores reais)*
- Bancos `local.db`: **NENHUM**
- Arquivos de sessão (`storage_state*.json`): **NENHUM**
- Planilhas `.xlsx` ou `.pdf` pessoais: **NENHUM**
- Chaves, senhas ou tokens *hardcoded* no código: **NENHUM** *(as ocorrências encontradas em código foram apenas validações de formato `libsql://`)*

---

## 4. Como Organizar a Planilha para Funcionar Sem Erros

Para manter a sincronização rápida, limpa e sem retrabalho, recomenda-se seguir esta estrutura fixa:

### Aba `Cálculo Prebenda` (origem da fila do mês)
- Manter o cabeçalho fixo na **linha 8** com os nomes padrão:
  - `NOME` (Coluna B)
  - `SUSTENTO PASTORAL` (Coluna C)
  - `INSS 11%` (Coluna D) / `INSS A REPASSAR` (Coluna H)
  - `DESPESAS MÉDICAS` (Coluna E) / `DESPESAS MÉDICAS A REPASSAR` (Coluna I)
  - `OUTROS` (Coluna F)
  - `IRRF` (Coluna J)
  - `E-MAIL` (Coluna N)
  - `SETOR/ MISSÃO` (Coluna R) → **usado como `LOCAL` no recibo PDF**
  - `CPF` (Coluna S)
  - `INSCRIÇÃO PIS/PASEP/NIT` (Coluna T) → **formatado automaticamente como `XXX.XXXXX.XX-X`**
- **Boa prática:** manter em `Cálculo Prebenda` **apenas** quem ainda precisa ser enviado naquele mês. Ao clicar em **`Atualizar da planilha`** no painel, quem saiu da aba e ainda estava `PENDENTE` é removido automaticamente da fila pendente (evitando linhas duplicadas ou reenvios indevidos).

### Aba `Cadastro de Pessoas` (base mestre)
- Cabeçalho na **linha 3**.
- Colunas principais: `NOME`, `CPF`, `NÃO ENVIAR`, `ENVIADO <MÊS/ANO>` (checkbox), `ASSINADO <MÊS/ANO>` (checkbox).
- **Boa prática:** evitar CPFs duplicados ou com espaços/letras extras. Quando o Robô 1 conclui o envio, ele marca automaticamente o checkbox `ENVIADO` como **`true`**.

### Aba `Validação de assinatura` (controle de conferência)
- Ao confirmar cada envio, o Apps Script adiciona automaticamente:
  - **Nome** na primeira linha vazia da **Coluna I** (sem duplicar).
  - **CPF** na primeira linha vazia da **Coluna A**.

### Sugestões de melhoria futura para a planilha
1. Padronizar os nomes das missões na Coluna R (ex.: evitar variações como `Fortaleza-GG` vs `Fortaleza - GG`).
2. Manter **uma aba de `ENVIADO` / `ASSINADO` por competência** ou coluna de data de envio para facilitar auditorias de meses anteriores.
3. Usar a **Data de Emissão** configurada no painel em `Configurar mês` como fonte única do recibo PDF.

---

## 5. Passo a Passo Mensal (Operação)

1. **Configurar o mês (`Configurar mês`):**
   - Defina `Mês`, `Ano`, `Data do recibo` e cole a **URL direta da pasta** da Clicksign (ex.: `https://app.clicksign.com/accounts/63052/folders/<ID>`).
   - O **Assunto** e a **Mensagem** já vêm preenchidos no padrão oficial:
     - Assunto: `Recibo de Prebenda de {MÊS} de {ANO}`
     - Mensagem: *Olá, Este é seu Recibo de Prebenda de {MÊS} de {ANO} para ser assinado em 30 dias a contar da data de envio. Peço desculpas pelo atraso no envio. Shalom, Melissa Braga — Assistência Comunitária*
2. **Importar dados (`Atualizar da planilha`):**
   - Com a competência selecionada no topo, clique em **`Atualizar da planilha`**.
   - Cada mês fica salvo isoladamente no banco (`Agosto/2026` nunca apaga `Setembro/2026`).
3. **Gerar PDFs (`Gerar PDFs da Competência`):**
   - Gera os ~1.291 recibos no modelo oficial em ~20–60 segundos (lotes paralelos de 10 direto no R2).
   - É possível gerar/conferir 1 PDF individual pelo ícone roxo na própria linha da fila.
   - Ao final, use **`Baixar ZIP`** para arquivar todos os PDFs do mês em um único arquivo.
4. **Garantir sessão ativa:**
   - Abra a Clicksign logada no Chrome e clique na mini-extensão **Prebendas - Sessão Clicksign → Enviar sessão para o painel**.
5. **Disparar em lotes (`▶ Iniciar disparos`):**
   - Defina `Parar até a linha` ou rode pelo GitHub Actions com `limite_lote = 50` a `100`.
   - O Robô 1 anexa o PDF na pasta da competência, seleciona/cadastra o signatário na agenda, define **lembretes automáticos a cada 14 dias**, envia, confirma pela tela `Acompanhar envelope / Enviar outro` e marca a planilha automaticamente.
6. **Acompanhar assinaturas (`Sincronizar Assinaturas`):**
   - Roda automaticamente 4x/dia em dias úteis (09h, 12h, 15h e 18h BRT) e também manualmente pelo botão no painel.
   - Cruza **apenas** documentos que contenham a competência selecionada no nome (ex.: `agosto 2026`).

---

## 6. Capacidade e Tempo Estimado (~1.291 envios/mês)

| Recurso | Limite Gratuito | Uso Estimado / Mês | Situação |
| :--- | :--- | :--- | :--- |
| **Cloudflare R2** | 10 GB/mês | ~4 MB (~3 KB por PDF) | ~0,04% da cota |
| **Turso** | 5 GB / 500M leituras | ~2 MB | Folga ampla |
| **Vercel** | 100 GB banda / 12 funções | 0 bytes de PDF no servidor (10/12 funções) | Folga ampla |
| **GitHub Actions** | 2.000 min/mês | ~450–560 min (~20–25s por envio) | ~25% da cota |

- **1 lote de 100 envios:** ~35 a 42 minutos.
- **Total de 1.291 envios:** ~7h30 a 9h no total (distribuído em lotes de 50–100).
