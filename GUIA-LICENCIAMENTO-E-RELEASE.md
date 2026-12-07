# Guia de Licenciamento, Proteção e Release (modelo DepGest)

Este documento descreve, de ponta a ponta, como funciona o sistema de **chaves de licença**,
o **protetor anti-cancelamento (chargeback)** e o **fluxo de publicação/atualização automática**
de um app Electron vendido no Mercado Livre — exatamente como foi feito no DepGest.

Serve como referência para reproduzir o mesmo esquema em **outro projeto parecido**.
Onde aparecer `<...>`, troque pelos valores do projeto novo.

---

## 1. Arquitetura geral

```
Cliente compra no Mercado Livre
        │
        ▼
   n8n (automação)  ──►  Edge Function "gerar-licenca" (Supabase)
        │                      │ cria linha em "licencas" com chave DEP-XXXX-XXXX-XXXX
        │                      ▼
        └──► entrega a chave ao cliente (mensagem ML / e-mail)

Cliente instala o .exe  ──►  tela de Ativação  ──►  Edge/anon valida a chave
        │                                                   │
        ▼                                                   ▼
   SQLite local (tabela "licenca")              Supabase (tabela "licencas")

App rodando  ──► heartbeat "validar-licenca" (abertura + a cada 4h)
                 └─ se bloqueada no painel → app trava na próxima validação
```

Três serviços externos:

| Serviço | Papel |
|---|---|
| **Supabase** | Banco (`licencas`, `lojas`, dados do cardápio), Storage (fotos/logo), Edge Functions, RLS |
| **GitHub Releases** | Hospeda o instalador `.exe` + `latest.yml` para o auto-update |
| **n8n** | Recebe o webhook da venda no Mercado Livre e chama `gerar-licenca` |

Princípio de segurança central: **a anon key fica embutida no app; a service_role NUNCA é distribuída.**
Toda operação privilegiada (criar/validar licença, upload em Storage, escrever em tabelas protegidas por RLS)
é feita por uma **Edge Function** que roda no servidor com a service_role. O app só chama a função com a anon key.

---

## 2. Supabase — configuração base

### 2.1 Projeto e chaves
- Crie um projeto. Anote o **project-ref** (ex.: `vxrhlljvjqdbpfngpzro`) e a **URL** `https://<ref>.supabase.co`.
- Duas chaves importam:
  - **anon key** → embutida no código do app (`electron/lib/supabase.ts`). Pode vazar; a RLS protege o banco.
  - **service_role key** → NUNCA no app distribuído. Fica só:
    - como variável de ambiente automática dentro das Edge Functions (`SUPABASE_SERVICE_ROLE_KEY`);
    - em `.env.electron` **apenas para dev** (esse arquivo não entra no build de produção).

### 2.2 Tabela `licencas` (no Supabase)
Colunas mínimas:
```
id, chave (text único), ativa (bool), nome_titular, cnpj,
machine_id (text), data_ativacao, data_expiracao, order_id_ml, created_at,
-- protetor:
bloqueada (bool default false), motivo_bloqueio (text), ultima_validacao (timestamp)
```

### 2.3 RLS (Row Level Security) — o que travar
A regra de ouro: **anon só lê o necessário; nunca escreve direto.** Migrações usadas:

- `licencas`: bloquear `INSERT/UPDATE/DELETE` para anon (só service_role escreve, via Edge Function).
- `licencas`: restringir `SELECT` (anon pode ler a própria linha pela chave na ativação — ver função).
- `storage.objects`: remover policies de upload do anon; manter **leitura pública** dos buckets de imagem; limitar 5 MB e MIME de imagem.
- Tabelas `lojas` e tabelas do cardápio: escrita só via service_role (Edge Function). Leitura pública (o cardápio web lê).

> ⚠️ **Lição aprendida:** se você travar a escrita por RLS mas o código do app tentar escrever com a chave
> que vira anon em produção, aparece **"new row violates row-level security policy"** ou **"Bucket not found"**.
> A correção é sempre **rotear a escrita por uma Edge Function** (seção 4), não afrouxar a RLS.

---

## 3. A chave de licença

- Formato: **`DEP-XXXX-XXXX-XXXX`** (prefixo + 3 blocos de 4 caracteres `A-Z0-9`).
  - Para o projeto novo troque o prefixo (ex.: `LOJA-XXXX-XXXX-XXXX`) e ajuste o regex em dois lugares:
    - validação no main (`licenca:verificar`): `^DEP-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$`
    - formatação na tela de ativação (`formatarChave`).
- A chave é gerada pela Edge Function `gerar-licenca` (chamada pelo n8n) e gravada em `licencas`.
- **Vínculo por máquina (`machine_id`):** hash SHA-256 de `hostname + modelo de CPU + plataforma + arquitetura`.
  Na 1ª ativação o app grava o `machine_id` na linha; se outra máquina usar a mesma chave,
  a ativação é recusada ("já está ativada em outro computador"). Isso impede revenda da chave.

### 3.1 Ativação (o que o app faz) — `licenca:verificar(chave)`
1. Valida o formato pelo regex.
2. Busca a linha em `licencas` pela `chave` (via anon).
3. Recusa se: não existe / `ativa=false` / `bloqueada=true` / `data_expiracao` passada / `machine_id` de outra máquina.
4. Se for a 1ª ativação, grava `machine_id` + `data_ativacao` no Supabase.
5. Grava a licença na tabela **local** SQLite (`licenca`, sempre `id=1`) — daí em diante o app abre offline.

> Licença **vitalícia** = `data_expiracao` nulo. (Foi a opção escolhida no DepGest.)

---

## 4. Edge Functions (Deno) — padrão de segurança

Toda função segue o mesmo molde: CORS, cria o client com `SUPABASE_SERVICE_ROLE_KEY`
(injetada automaticamente pelo runtime), faz a operação privilegiada, devolve JSON.

Funções do DepGest:

| Função | Para quê | Observação de deploy |
|---|---|---|
| `gerar-licenca` | n8n cria a licença na venda | **não mexer** depois de pronta |
| `buscar-licenca` | consulta de licença | **não mexer** |
| `validar-licenca` | heartbeat do protetor | deploy com `--no-verify-jwt` |
| `upload-logo` | upload do logo da loja | cria bucket se faltar |
| `upload-foto-produto` | upload de foto de produto | cria bucket `cardapio-fotos` se faltar |
| `sync-cardapio` | sincroniza produtos/categorias/preços | escreve nas tabelas do cardápio |

### 4.1 Como o app chama (anon) e a função executa (service_role)
No main (Electron), com a anon key:
```ts
const { data, error } = await supabaseAnon.functions.invoke('nome-da-funcao', { body: {...} })
```
Dentro da função (Deno):
```ts
const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,   // bypassa RLS, só no servidor
)
```

### 4.2 Comandos de deploy
> Você precisa estar logado: `supabase login` (faça você mesmo; o agente não deve manusear seu token).

```
supabase functions deploy <nome-da-funcao> --project-ref <ref>
# validar-licenca é chamada sem contexto de auth → use:
supabase functions deploy validar-licenca --project-ref <ref> --no-verify-jwt
```

---

## 5. Protetor anti-cancelamento / chargeback

Objetivo: se o comprador cancelar/pedir reembolso no Mercado Livre de má-fé, **derrubar a licença**.

Decisões do DepGest:
- **Vitalícia + bloqueio manual** (você decide quando bloquear).
- **Bloqueio pelo painel do Supabase**: na linha da `licencas`, marque `bloqueada = true` (opcional: `motivo_bloqueio`).
- **Carência offline de 3 dias**: o app continua funcionando sem internet por até 3 dias após a última validação;
  passou disso sem validar, ele pede conexão.

### 5.1 Como funciona o heartbeat — `licenca:validar`
- Roda **ao abrir o app** e **a cada 4 horas** (setInterval no `App.tsx`).
- Chama a Edge Function `validar-licenca` com `{ chave, machine_id }`. Respostas:
  - `status: 'ok'` → atualiza `ultima_validacao` local, libera.
  - `status: 'bloqueada'` ou `'maquina_invalida'` → zera `ativa` local e joga o usuário pra tela de ativação com a mensagem de bloqueio.
  - erro/sem internet → aplica **carência** (libera se faltam ≤3 dias desde `ultima_validacao`/`data_ativacao`).
- A tela de Ativação aceita uma prop `mensagemBloqueio` e mostra um banner vermelho.

### 5.2 Como BLOQUEAR um cliente (passo a passo)
1. Supabase → Table Editor → `licencas` → ache a linha pelo `order_id_ml` ou `nome_titular`.
2. Set `bloqueada = true` (e `motivo_bloqueio` se quiser texto custom).
3. Na próxima abertura ou no próximo ciclo de 4h, o app do cliente trava sozinho.
   (Para desbloquear: `bloqueada = false`.)

> Importante: o `licenca:verificar` (reativação) também checa `bloqueada`, então o cliente não consegue
> reativar digitando a chave de novo.

---

## 6. Atualização automática (electron-updater + GitHub Releases)

### 6.1 Config no `package.json`
```jsonc
"build": {
  "appId": "com.<seuapp>.app",
  "productName": "<SeuApp>",
  "directories": { "output": "release" },
  "files": ["dist/**/*", "dist-electron/**/*"],
  "win": { "target": "nsis", "icon": "public/icon.ico" },
  "nsis": { "oneClick": true, "perMachine": false, "allowToChangeInstallationDirectory": false, "deleteAppDataOnUninstall": false },
  "publish": { "provider": "github", "owner": "<usuario-github>", "repo": "<repo>" }
}
```

### 6.2 No main (já implementado)
```ts
import { autoUpdater } from 'electron-updater'
// ao iniciar (só em produção):
if (!isDev) autoUpdater.checkForUpdates()
autoUpdater.on('update-downloaded', () => mainWindow?.webContents.send('update:downloaded'))
ipcMain.on('update:install', () => autoUpdater.quitAndInstall())
```
O renderer mostra um banner "Reiniciar e atualizar" quando recebe `update:downloaded`.

---

## 7. ⭐ Caminho de RELEASE no GitHub (passo a passo SEM ERROS)

Este é o procedimento que **dá certo de primeira**. Faça tudo a partir da **raiz do repositório real**
(não de worktree) e na branch `main`.

> **Armadilha nº 1 (a que mais quebra):** o electron-builder gera o instalador com **nome ESPAÇADO**
> (`<SeuApp> Setup X.Y.Z.exe`), mas o `latest.yml` referencia o nome **HIFENIZADO**
> (`<SeuApp>-Setup-X.Y.Z.exe`). Se você subir só o arquivo espaçado, o auto-update quebra
> ("arquivo não encontrado"). Solução: **criar cópias hifenizadas** antes de publicar.

### Passo 1 — Bump da versão
Edite `"version"` no `package.json` (ex.: `1.0.14` → `1.0.15`).

### Passo 2 — Build + empacotamento
```powershell
npm run dist:win
```
Saída em `release/`:
- `<SeuApp> Setup X.Y.Z.exe`           (espaçado)
- `<SeuApp> Setup X.Y.Z.exe.blockmap`  (espaçado)
- `latest.yml`                          (já aponta para o nome hifenizado)

### Passo 3 — Criar as cópias HIFENIZADAS (bytes idênticos → sha512 continua válido)
```powershell
cd release
Copy-Item "<SeuApp> Setup X.Y.Z.exe"          "<SeuApp>-Setup-X.Y.Z.exe" -Force
Copy-Item "<SeuApp> Setup X.Y.Z.exe.blockmap" "<SeuApp>-Setup-X.Y.Z.exe.blockmap" -Force
```
(Opcional, recomendado) confira que o sha512 da cópia bate com o do `latest.yml`:
```powershell
$sha = [System.Security.Cryptography.SHA512]::Create()
$bytes = [System.IO.File]::ReadAllBytes((Resolve-Path "<SeuApp>-Setup-X.Y.Z.exe"))
[Convert]::ToBase64String($sha.ComputeHash($bytes))   # deve ser igual ao sha512 do latest.yml
```

### Passo 4 — Commit + push do código
```powershell
cd ..
git add -A
git commit -m "release: vX.Y.Z - <resumo>"
git push origin main
```

### Passo 5 — Criar a Release com os 3 assets HIFENIZADOS + latest.yml
```powershell
cd release
gh release create vX.Y.Z `
  "<SeuApp>-Setup-X.Y.Z.exe" `
  "<SeuApp>-Setup-X.Y.Z.exe.blockmap" `
  "latest.yml" `
  --title "vX.Y.Z" `
  --notes "Descreva as mudanças aqui."
```

### Passo 6 — Conferir
```powershell
gh release view vX.Y.Z --json tagName,assets --jq '.tagName, (.assets[].name)'
```
Deve listar exatamente:
```
vX.Y.Z
<SeuApp>-Setup-X.Y.Z.exe
<SeuApp>-Setup-X.Y.Z.exe.blockmap
latest.yml
```
Pronto — os clientes instalados recebem a atualização sozinhos.

> O `gh` precisa estar autenticado (`gh auth login`) com permissão no repo `<usuario-github>/<repo>`.

---

## 8. Armadilhas conhecidas (e como passar direto)

1. **`better-sqlite3` não compila** (Node novo, sem Visual Studio Build Tools):
   use o binário pré-compilado. O projeto tem `scripts/setup-sqlite.js` (roda no `postinstall`) que baixa o
   prebuilt para a versão do Electron. Se `node_modules` quebrar, recupere com:
   ```powershell
   npm install --ignore-scripts   # restaura pacotes JS sem tentar compilar nativo
   node scripts/setup-sqlite.js   # baixa o prebuilt do better-sqlite3 p/ Electron
   ```
2. **Nome espaçado vs hifenizado** no release (ver Passo 3). É a causa nº 1 de update quebrado.
3. **"Bucket not found" / erro de RLS** ao salvar imagem ou sincronizar:
   significa que o código está escrevendo direto com a chave que vira anon em produção.
   Sempre rote por Edge Function com service_role (seção 4).
4. **Sempre rode build/commit/release da raiz do repo real e da branch `main`** — não de worktree.
5. **Nunca embuta a service_role no app.** Se "faltar a chave de envio" em produção, a resposta é Edge Function,
   não colocar a service_role no build.
6. **Edge Functions têm que estar deployadas** antes do recurso funcionar — inclusive no dev, já que o app
   passa a depender delas. Publicar o `.exe` sem deployar as funções = recurso quebrado até o deploy.

---

## 9. Checklist para clonar isso num PROJETO NOVO

- [ ] Novo projeto Supabase; anotar `project-ref` e URL.
- [ ] Colocar a **anon key** e a URL em `electron/lib/supabase.ts`.
- [ ] Criar tabela `licencas` (com `bloqueada`, `motivo_bloqueio`, `ultima_validacao`) e demais tabelas.
- [ ] Aplicar as migrações de RLS (bloquear escrita anon; leitura pública de Storage).
- [ ] Trocar o **prefixo da chave** e ajustar o regex em `licenca:verificar` e `formatarChave`.
- [ ] Adaptar e deployar as Edge Functions (`gerar-licenca`, `buscar-licenca`, `validar-licenca`, uploads, sync).
- [ ] Configurar o n8n: webhook da venda ML → `gerar-licenca` → entrega da chave.
- [ ] No `package.json`: `appId`, `productName`, `publish.owner`, `publish.repo`.
- [ ] Criar o repositório GitHub `<usuario-github>/<repo>` e autenticar `gh auth login`.
- [ ] Testar o ciclo completo: gerar chave → ativar → bloquear no painel → app trava → desbloquear.
- [ ] Publicar a v1.0.0 seguindo a **seção 7**.

---

### Valores atuais do DepGest (referência)
- Repo GitHub: `marcelodevelop12-prog/depgest` → releases em `https://github.com/marcelodevelop12-prog/depgest/releases`
- Supabase project-ref: `vxrhlljvjqdbpfngpzro`
- Prefixo da chave: `DEP-`
- Carência offline: 3 dias • Heartbeat: abertura + 4h • Licença: vitalícia + bloqueio manual
