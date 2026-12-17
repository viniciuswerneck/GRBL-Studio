# GRBL Studio — Arquitetura

> Visão de arquitetura (**atual** e **alvo**). Para o plano de execução, veja
> [PLANO_DE_ACAO.md](PLANO_DE_ACAO.md); para requisitos, [PRODUCT_SPEC.md](PRODUCT_SPEC.md).

---

## 1. Visão geral

Aplicação **Electron + TypeScript** com a separação padrão em três processos,
isolados por `contextIsolation`:

```
┌──────────────────────────────────────────────────────────────┐
│ RENDERER (UI)                                                │
│  views · state · preview 2D · formulários                    │
│  fala com o main SOMENTE via window.grbl (preload)           │
└───────────────▲───────────────────────────┬──────────────────┘
                │ eventos IPC (push)         │ invoke IPC (request)
┌───────────────┴───────────────────────────▼──────────────────┐
│ PRELOAD (contextBridge)  — contrato tipado, sem Node exposto  │
└───────────────▲───────────────────────────┬──────────────────┘
                │                            │
┌───────────────┴────────────────────────────▼──────────────────┐
│ MAIN (Node/Electron)                                          │
│  ┌──────────────┐  ┌──────────────┐  ┌────────────────────┐  │
│  │ GrblClient   │  │ SettingsStore│  │ file:save/open     │  │
│  │ (protocolo)  │  │              │  │ (dialog + fs)      │  │
│  └──────┬───────┘  └──────────────┘  └────────────────────┘  │
│         │                                                     │
│  ┌──────▼───────┐                                             │
│  │ SerialTransport │ ── USB/Serial ──▶ Gravadora (firmware GRBL) │
│  └──────────────┘                                             │
└───────────────────────────────────────────────────────────────┘
```

**Princípios**

1. **UI não bloqueia**: envio e parsing ficam no main; a conversão
   imagem → G-code roda em um **Web Worker** no renderer
   (`src/renderer/gcode.worker.ts`) sobre funções puras em `src/shared/image/*`.
2. **Protocolo isolado da UI**: `GrblClient` e o parser são puros e testáveis.
3. **IPC tipado**: canais explícitos, payloads validados, nada de `invoke` genérico.
4. **Segurança**: `nodeIntegration: false`, `contextIsolation: true`, superfície IPC mínima.

---

## 2. Camadas e responsabilidades

### Renderer (frontend)

- **Alvo:** TypeScript + framework leve (Svelte/React) via `electron-vite`
  (ver ADR-2 no plano).
- **Atual:** `public/index.html` + `public/renderer.js` + `public/style.css`
  (vanilla JS). A aparência vem de tokens (`public/tokens.css`) com **11 temas**
  (RF-APP-1); os textos são aplicados por i18n (`data-i18n*` → `public/i18n.js`).
- Responsável por: interface, entrada do usuário, DRO/estado, console,
  preview 2D (canvas), formulários de configuração e importação.
- **Abertura de arquivos** é feita por diálogos nativos no main
  (`file:open-image` / `file:open-gcode`), com filtros tipados em
  `shared/fileFilters.ts` — o `<input type=file>` foi removido para garantir
  filtro consistente e nenhum caminho vindo do renderer.
- Cada ação desabilitada explica o motivo na UI (`#runHint`, `#portHint`,
  `title` + texto do passo em "Imagem → G-code"), já que o fluxo tem 3 etapas
  (escolher imagem → gerar G-code → conectar e enviar).
- **Worker de imagem** (`src/renderer/gcode.worker.ts` → `public/gcode.worker.js`
  via esbuild): executa `shared/image/*` fora da thread principal (ADR-7) e
  devolve o G-code mais a grade processada para o preview.

### Boot e carregamento sob demanda (RNF-11)

O primeiro paint é orçado em ≤ 1,5 s, então o boot carrega **só o que a
primeira tela usa**:

- **Main:** `electron-updater` e `serialport` entram por `await import()` —
  nunca no topo do módulo. O updater só é carregado depois da janela criada; a
  API serial, ao listar portas ou conectar. `BrowserWindow` principal é criada e
  recebe `loadFile` **antes** do splash; o splash entra só se a janela não
  estiver pronta em 400 ms.
- **Rede:** o stack de rede fica no processo browser
  (`NetworkServiceInProcess2`, `src/main/index.ts`). O app só faz rede para
  procurar atualizações; sem isso o Chromium sobe um processo `utility` de
  ~26 MB mesmo ocioso (−11 MB no total). Ver `BENCHMARK.md` §6.6.
- **Renderer:** `index.html` referencia apenas os bundles do primeiro paint
  (i18n, materiais, máquinas, ajustes, preview, retomada, macros, teste de
  material e `renderer.js`). Tabelas de símbolos e editor vetorial usam
  `loadBundle(arquivo)` — um `<script>` injetado uma única vez, com a Promise
  memorizada. Os símbolos são pré-aquecidos em `requestIdleCallback` (2 s após o
  boot); o editor vetorial carrega em `ensureDesign()`, chamado por
  `openDesignModal()` e `openSvgImport()`.
- **Regra:** módulo pesado novo (tabela, biblioteca, encoder) **não** entra como
  `<script>` em `index.html`; entra por `loadBundle()` no ponto de uso. Só o que
  a primeira tela pinta pode ser síncrono.

### Preload (ponte)

- Expõe `window.grbl` com métodos explícitos via `contextBridge`.
- É **empacotado** com esbuild (`dist/preload/index.js`) porque roda com
  `sandbox: true` e não pode usar `require` relativo.
- **Não** expõe `ipcRenderer` cru nem APIs Node.

### Main (Node/Electron)

| Módulo | Responsabilidade | Status |
| :--- | :--- | :--- |
| `main/index.ts` | Bootstrap da janela e ciclo de vida do app. | ✅ |
| `main/ipc.ts` | Handlers IPC tipados (wiring entre UI e serviços). | ✅ |
| `services/SerialTransport` | Abrir/fechar porta, *line framing*, erros, desconexão. | ✅ |
| `services/TcpTransport` | Transporte WiFi/serial-over-network (ESP8266) sobre TCP (RF-CON-7). | ✅ |
| `services/GrblClient` | Fila de envio (janela por bytes), `ok`/`error`, tempo real, overrides, status. | ✅ |
| `shared/protocol.ts` | Parser de status/`$$`/erros/alarmes (funções puras). | ✅ |
| `shared/channels.ts` | Nomes de canais IPC (fonte única). | ✅ |
| `services/PrefsStore` | Persistência em `<userData>/prefs.json` (ADR-6): porta, baud, tema, idioma, unidades, macros. | ✅ |
| `services/JobLibrary` | Últimos jobs executados em `<userData>/joblib/` (índice + programa gzip). | ✅ |
| `services/JobQueueStore` | Fila de trabalhos em `<userData>/queue.json` (RF-GC-13): só caminho/nome/estado, escrita atômica e **lista de permissão** de leitura — o renderer não lê arquivo arbitrário. | ✅ |
| `shared/appInfo.ts` | Identidade do app (nome, autor, licença, URLs) + whitelist de links externos. | ✅ |
| `main/menu.ts` | Menu nativo (Exibir/Tema/Idioma/Ajuda→Sobre) montado no idioma ativo. | ✅ |
| `ipc.ts` (`file:save-gcode`) | Diálogo nativo e escrita do `.gcode` gerado pela UI. | ✅ |
| `ipc.ts` (`file:open-image` / `file:open-gcode`) | Diálogos nativos de abertura; devolvem nome + bytes/texto (nunca deixam o renderer informar caminho). | ✅ |
| `shared/fileFilters.ts` | Filtros dos diálogos e validação de extensões (funções puras). | ✅ |
| `shared/i18n/*` | Catálogos pt-BR/en/es, `t()`/`detectLocale`/`slugify` (puros) e `applyDom` (renderer). | ✅ |
| `shared/themes.ts` | Catálogo dos 11 temas (id, variante, rótulo i18n, amostra). | ✅ |

### Desenho vetorial (Fase P2.1)

| Módulo | Responsabilidade | Status |
| :--- | :--- | :--- |
| `shared/design.ts` | Formas (`Shape`), **camadas/operações** (`DesignLayer`, ordem de execução e parâmetros por camada), validação e `designToGcode` (contorno G0/G1 + M3/M4; **espessura do traço** = faixa centrada; **`M5` antes de trocar potência/modo**). | ✅ |
| `shared/designEditor.ts` | Edição pura: hit-test, *handles*, marquee, zoom, espelhar, distribuir, matriz, agrupar. | ✅ |
| `shared/fonts.ts` | Fonte single-stroke (Hershey Simplex) → polilinhas. | ✅ |
| `shared/hatch.ts` | Preenchimento por varredura (`zigzagHatch`, máscara → linhas). | ✅ |
| `shared/boolean.ts` | Clipagem booleana por **cobertura** (união/intersecção/exclusão/subtração), com furos por paridade e agrupamento de aninhados. | ✅ |
| `shared/offset.ts` | Offset de contornos fechados (`miter`/`round`/`bevel`, passadas concêntricas) com guarda de colapso; offset de polilinha aberta e `strokePaths` (espessura centrada). | ✅ |

### Símbolos: QR Code, Data Matrix e código de barras (fases S1–S3)

| Módulo | Responsabilidade | Status |
| :--- | :--- | :--- |
| `shared/symbol/qr.ts` | Encoder QR (ISO/IEC 18004: modos, RS GF(256), máscaras, formato/versão) → matriz binária + metadados. | ✅ |
| `shared/symbol/datamatrix.ts` | Encoder **Data Matrix ECC200** (ISO/IEC 16022, modo ASCII/Latin-1, RS em GF(256) 0x12D, blocos intercalados, colocação Utah) → matriz + metadados. | ✅ |
| `shared/symbol/pdf417.ts` | Encoder **PDF417** (ISO/IEC 15438: *start*/*stop*, indicadores por cluster, compaction Numeric 902 e Byte 901/924, RS em GF(929)) → matriz retangular + metadados. Tabelas geradas por script. | ✅ |
| `shared/symbol/barcode/*` | Encoders 1D: Code 128 (inclui **GS1-128**), EAN-13/8, UPC-A, Code 39, **ITF-14**, **Codabar** e **Code 93** → barras + HRI + avisos. Tabelas geradas por script. | ✅ |
| `shared/symbol/mask.ts` | Matriz/barras → segmentos de varredura (usa `zigzagHatch`); overscan/polaridade. | ✅ |
| `shared/symbol/gcode.ts` | Símbolo + parâmetros → G-code GRBL (M3/M4, `M5` antes de `G0`, 3 decimais, passes). Pipeline 2D comum (`matrixToGcode`) para QR e Data Matrix. | ✅ |
| `shared/batch.ts` | **Lote / dados variáveis** (puro): CSV/TSV com aspas/BOM/CRLF e detecção de separador e cabeçalho, modelo de campos (`{1}`, `{nome}`, `{i:03}`, `{total}`, `{{`/`}}`) com validação por código de erro, geração das peças e sanitização do que é persistido. | ✅ |
| `shared/production.ts` | **Modo produção** (puro): máquina de estados da série de cópias (`idle → running → waiting → done`), total normalizado (1…999), contagem de concluídas, repetição da peça interrompida e progresso. Sem protocolo, DOM ou máquina. | ✅ |
| `shared/materialPresets.ts` | **Presets de material** (puro): normalização (nome/id/faixas), upsert/dedupe (nome + módulo + ação), teto de 100, **dose** em J/mm, conversão entre módulos preservando a dose e (de)serialização **JSON** tolerante. Sem DOM/IPC. | ✅ |
| `shared/focusTest.ts` | **Teste de foco (spot)** (puro): escada de Z **relativa** (G91/G90, soma dos passos = 0) com duas potências por passo, legenda por passo e normalização dos campos. O Z nunca é absoluto. | ✅ |

> Dois bundles esbuild (`public/qrcode.js` → `GRBL_QR`, `public/barcode.js` →
> `GRBL_BARCODE`) e dois overlays no renderer (o 2D escolhe **QR × Data Matrix ×
> PDF417**), no mesmo padrão de `materialTest`. Os últimos ajustes ficam em
> `Prefs.symbols` (sanitizados no main; o conteúdo nunca é persistido). Plano
> completo em [`PLANO_QR_BARCODE.md`](PLANO_QR_BARCODE.md); **Aztec** e o
> símbolo como objeto seguem abertos.
>
> O **lote** (RF-SYM-10) usa os mesmos ajustes de símbolo: `public/batch.js` →
> `GRBL_BATCH` resolve só a planilha/modelo/peças (puro) e o renderer encadeia
> com o gerador (que ele carrega sob demanda) e com a fila de envio. Cada peça é
> gerada na hora — nada de N programas na memória — e o progresso fica em
> `Prefs.batch` (sem persistir planilhas acima de 200 KB).
>
> O **teste de foco** (RF-IMG-13) segue o padrão do teste de material (mesmo
> modal de campos, `public/focusTest.js` → `GRBL_FOCUS_TEST`), mas carrega o
> bundle sob demanda e não persiste ajustes.
>
> Os **presets de material** (RF-IMG-14) são `public/presets.js` →
> `GRBL_PRESETS` (também sob demanda) e persistem em `prefs.materialPresets`;
> importar/exportar usa os diálogos nativos do main (`file:open-presets` /
> `file:save-presets`), com o JSON montado/lido no módulo puro.
>
> O **modo produção** (RF-GC-12) é ainda mais enxuto: `public/production.js` →
> `GRBL_PRODUCTION` decide só a máquina de estados da série (cópia atual,
> concluídas, repetir a interrompida, fim) e o renderer reenvia **o mesmo**
> programa pela fila normal (`beginJob`, sem repetir o pré-voo). O estado vive na
> sessão: fechar o app encerra a série (o programa continua no arquivo).

### Imagem → G-code (Fase 5)

| Módulo | Responsabilidade | Status |
| :--- | :--- | :--- |
| `shared/image/adjust.ts` | Cinza (alfa composto sobre branco), brilho, contraste, white clip, inversão, B&W. | ✅ |
| `shared/image/dither.ts` | Floyd–Steinberg e limiar (1-bit). | ✅ |
| `shared/image/raster.ts` | Geometria da varredura (linhas/mm, direção, ponto) + reamostragem bilinear. | ✅ |
| `shared/image/gcode.ts` | Emissão M3/M4, `S` limitado a `[sMin, sMax]`, gaps com `G0`, invariantes de área. | ✅ |
| `shared/image/format.ts` | Utilitários dos emissores: `formatCoord` (3 decimais), `MAX_S` e invariante da área de trabalho. | ✅ |
| `shared/image/contour.ts` | Traçado de contornos (arestas + resolução de sela) e simplificação RDP (RF-IMG-6). | ✅ |
| `shared/image/vector.ts` | Emissão de G-code de recorte (contorno fechado a `sMax`) + grade de preview binária (RF-IMG-6). | ✅ |
| `shared/image/centerline.ts` | Centerline: máscara de trabalho (redução limitada), afinamento de Zhang–Suen com lista de borda, traçado em polilinhas abertas, poda de esporões e RDP (RF-IMG-16). | ✅ |
| `renderer/gcode.worker.ts` | Executa o pipeline fora da thread principal (ADR-7). | ✅ |

---

## 3. Comunicação serial e protocolo

- Biblioteca: **`serialport`**.
- Terminador de linha: `\n`.
- **Streaming com janela por bytes (contagem de caracteres):** até o tamanho do
  buffer RX do GRBL (de `[OPT:…]`; 128 bytes por padrão) de linhas sem `ok`; cada
  `ok` libera espaço (ADR-4). Esperar cada `ok` — send-response puro — esvaziava
  o buffer da máquina quando o PC estava ocupado. Consultas (`$$`, `$I`) só vão
  com a janela vazia.
- **Vigia de `ok` (stall, RF-GC-3):** um único timer (`stallMs`, 8 s) rearmado
  a cada envio/`ok`. Com o planner cheio o GRBL só confirma quando um bloco
  termina, então um trecho longo e lento fica legitimamente vários segundos sem
  `ok`: se o último `?` (dentro de `stallMs`) mostra `Run`/`Jog`/`Hold`/`Door`/
  `Home`, o vigia apenas rearma. Fora disso, avisa e pausa o envio; o primeiro
  `ok` que chegar depois retoma o envio sozinho (sem reconectar).
  Parar/Reset (`0x18`) limpam as linhas em voo e também o estado de stall.
- **Parada controlada (RF-GC-3):** soft reset com a máquina em movimento faz o
  GRBL entrar em `ALARM:3` e perder a posição. **Parar** e um `error:` numa
  linha do job mandam `!` + `?`, esperam um status parado (`Hold:0`, `Idle`,
  `Alarm`, `Door`…; `Hold:1` ainda desacelera) e só então o `0x18` — posição
  preservada e sem alarme. Sem resposta em 3 s, reseta assim mesmo. Nada sai
  para a máquina durante a espera. **Reset** continua imediato (emergência).
- **Porta caiu (RF-GC-3):** `close` do transporte sem `disconnect()` (cabo USB,
  CDC re-enumerado, Wi-Fi) aborta o job em curso com aviso, falha a consulta
  pendente e limpa fila/janela/vigia; nada mais é escrito no transporte morto.
  `close` atrasado de um transporte antigo é ignorado. `disconnect()` com job em
  curso termina em `aborted` (antes: `idle`).
- **IPC de máquina validado no main:** jog, origem, overrides e início de job
  passam por `shared/ipcGuards.ts` (números finitos e limitados, ações
  conhecidas, linhas de texto); inválido devolve `false` e não vira G-code.
- **Reset da máquina (RF-GC-3):** o banner `Grbl 1.1x ['$' for help]` indica que
  o GRBL reiniciou (botão, queda de energia, DTR ou o próprio `0x18`) e perdeu
  o buffer. O cliente esquece as linhas em voo, reenvia uma consulta em voo
  (leituras são idempotentes) e aborta o job em curso avisando o operador.
- **Comandos de tempo real** (bytes únicos, **sem `\n`**):
  `?` status · `!` feed hold · `~` resume · `0x18` reset · `0x90–0x94` override.
  `?`, `!` e `~` digitados sozinhos no console também vão como byte único.
- **Linha limpa (RF-GC-3):** o GRBL tira `!`, `~`, `?` e bytes `0x80`–`0xFF`
  do fluxo como tempo real em qualquer posição — inclusive em comentários
  (`—` = E2 80 **94**, feed −1 %; `×` = C3 **97**, rapid 25 %). Toda linha
  (job, console, consulta) passa por `sanitizeLine()` em `shared/protocol`:
  remove `; …` e `( … )` e deixa só ASCII imprimível, sem mexer nos valores.
  Linha de job que fica vazia não é enviada, mas conta no progresso (`sent`
  segue as linhas do arquivo).
- **Parser de status:** `<Estado|MPos:…|WPos:…|FS:…|Ov:…|WCO:…>` → objeto tipado.
  O subestado do GRBL 1.1 (`Hold:0`, `Door:2`) vai para `status.sub` (antes o
  estado inteiro virava `Unknown`).

```
UI: Play ──▶ ipc ──▶ GrblClient.enqueue(lines)
                         │
                 ┌───────▼────────┐
                 │ fila de linhas │   (só avança ao receber "ok")
                 └───────┬────────┘
                         │ write("\n")
                 ┌───────▼────────┐
                 │ SerialTransport│──▶ GRBL
                 └───────┬────────┘
                         │ data / <status> / ok / error
                         ▼
              parser (shared/protocol) ──▶ eventos IPC ──▶ UI
```

---

## 4. Fluxo de um job

1. Usuário abre arquivo (G-code ou imagem → G-code).
2. Main valida, conta linhas e estima tempo; renderer desenha o preview.
3. Ao dar **Play**, o `GrblClient` enfileira as linhas e inicia o streaming.
4. Cada `ok` libera a próxima linha; a UI recebe progresso (`job:progress`).
5. Durante o job, o polling `?` atualiza estado/posição; overrides enviam bytes.
6. `error:`/`ALARM:` interrompem o job e notificam a UI com causa e ação
   (`error:` de linha do job também para a máquina: parada controlada).
7. Pause (`!`) → estado *Hold* → Resume (`~`) ou Stop (`!`, espera `Hold:0`,
   `0x18`).

---

## 5. Estado da aplicação

| Estado | Onde vive | Descrição |
| :--- | :--- | :--- |
| Conexão | main + renderer | Conectado/desconectado, porta, baud. |
| Status GRBL | main (polling) → renderer | Idle/Run/Hold/Alarm/Home/Jog… |
| Posição / feed | main → renderer | MPos/WPos, FS, overrides. |
| Arquivo + progresso | renderer (+ main no envio) | Nome, linhas, linha atual, tempo. |
| Preferências | main (`PrefsStore`) | Porta/baud padrão, tema, idioma, unidades, macros. |

---

## 6. Diferenças: atual × alvo

| Aspecto | Atual | Alvo |
| :--- | :--- | :--- |
| Renderer | Vanilla JS (TS + framework planejado) | TS + framework (electron-vite) |
| Protocolo | ✅ `GrblClient` + `shared/protocol.ts` testáveis | (concluído) |
| Envio | ✅ Fila com janela por bytes (contagem de caracteres) + `ok` | (concluído) |
| Feedback da serial | ✅ Eventos IPC tipados | (concluído) |
| Comandos de tempo real | ✅ Bytes únicos corretos | (concluído) |
| Status/alarmes | ✅ Polling `?` + parser de alarmes | (concluído) |
| Persistência | ✅ `<userData>/prefs.json` (`PrefsStore`) | (concluído) |
| Imagem → G-code | ✅ Web Worker + `shared/image/*` | Perfis de material (RF-IMG-8) ✅ |
| Config `$$` | ✅ Viewer/editor + `$#`/`$I`/`$G` | (concluído) |
| Preview 2D | ✅ Canvas (grid + contornos) | (concluído) |
| i18n | ✅ pt-BR/en/es (`shared/i18n/*` + `public/i18n.js`) | (concluído) |
| Temas | ✅ 11 temas (`shared/themes.ts` + `tokens.css`) | (concluído) |

---

## 6.1 i18n e temas (RF-APP-1/2/6/7)

- **Catálogos puros** em `src/shared/i18n/{pt-BR,en,es}.ts` (chave → texto).
  `en`/`es` são declarados com `satisfies Record<keyof typeof ptBR, string>`:
  o type-check recusa chave faltando ou sobrando (paridade garantida em 484
  chaves, reforçada em `tests/i18n.test.ts`).
- **Núcleo compartilhado** (`shared/i18n/index.ts`): `t(key, params)`,
  `hasKey`, `setLocale`/`getLocale`, `detectLocale(systemLocale)`, `slugify`.
  É importável pelo main (menu, diálogos, mensagens de alarme) e pelo renderer.
- **Bundle do renderer**: `shared/i18n/entry.ts` é empacotado pelo esbuild em
  `public/i18n.js` (IIFE global `GRBL_I18N`, sem dependências). O DOM é
  traduzido por `applyDom()` via atributos `data-i18n`, `-title`, `-placeholder`,
  `-aria` (CSP `script-src 'self'`: nada de inline).
- **Idioma**: `prefs.lang` (validado por `isLang`); sem preferência,
  `detectLocale(app.getLocale())` escolhe pt-BR/en/es na 1ª execução. Trocar o
  idioma re-traduz a UI e remonta o **menu nativo** (`rebuildMenu`).
- **Temas**: `shared/themes.ts` é a fonte única (11 ids, variante, rótulo i18n,
  amostra). O renderer aplica `html[data-theme]`; `tokens.css` só sobrescreve
  variáveis por tema (§DESIGN). `prefs.theme` é validado por `isThemeId`.
- **Identidade/links** (`shared/appInfo.ts` + IPC `app:info`): a versão vem de
  `app.getVersion()` (nunca hardcoded no renderer) e alimenta o rodapé e o modal
  **Sobre**. `app:open-external` só abre `https:` de hosts na whitelist
  (`isAllowedExternalUrl`) via `shell.openExternal`.

---

## 6.2 Perfis de máquina como dado (RF-MAQ-10)

- **Fonte única:** `src/shared/machines.ts` (catálogo tipado, `MachineProfile`).
  O esbuild empacota em `public/machines.js` (IIFE `GRBL_MACHINES`), carregado
  **antes** de `renderer.js` — mesmo padrão de `materials.ts`.
- **O que vive no perfil:** curso (`$130`/`$131`), homing (`$22`), módulo do
  laser, teto de `S` (`$30`), potência do laser "de apontar" e o conjunto
  **mínimo** de settings que o app garante (modo laser, limites, curso).
- **Quem consome:** `applyMachineProfile()` no renderer (aplica no formulário e,
  só com a máquina conectada, escreve os settings); `machineSMax()` é a
  referência da conversão % → `S` de imagens, materiais, desenho e QR Code.
- **Regra:** nenhum valor de máquina chumbado no renderer. A máquina é a fonte
  da verdade; o perfil é o ponto de partida (e o alvo do *smart connect*, P2.5).
- **Teste:** `tests/machines.test.ts` confere o catálogo e, principalmente, o
  perfil **Sculpfun C1** contra a coleta real
  (`tests/fixtures/machine-sculpfun-c1.json`) — ver `PLANO_MAQUINA.md` §11.

---

## 7. Padrões de código

- **TypeScript estrito** em main, preload e renderer.
- Lógica de protocolo/parsing em funções puras (fáceis de testar).
- IPC sempre tipado; nomes de canal em um único lugar (`shared/channels.ts`).
- Textos de UI **nunca hardcoded** no renderer/menu: sempre por chave i18n
  (`t('…')` ou `data-i18n`), com o pt-BR como fonte da verdade das chaves.
- Sem lógica de negócio dentro de handlers de UI.
- Lint + format com **Biome** (`biome.json`; `npm run lint`) no CI. A stack
  ESLint + `typescript-eslint` é inviável com o TypeScript 7 (compilador
  nativo, sem API JS) — por isso Biome, que traz parser próprio.
