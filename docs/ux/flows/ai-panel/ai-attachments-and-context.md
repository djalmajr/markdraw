---
id: ai-attachments-and-context
name: Anexar arquivos, seleções e skills
persona: power-user
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Instância e2e com configuração de IA vazia (mock de DEV)
  - Um chat aberto
walkable: partial
coverage:
  - `packages/ui/src/components/ai-panel.vtest.tsx:398`
  - `packages/ui/src/components/ai-panel.vtest.tsx:422`
  - `packages/ui/src/components/ai-panel.vtest.tsx:1304-2291`
  - `packages/ui/src/components/ai-panel-conversation.vtest.tsx`
  - `packages/ui/src/components/ai-panel-writing.vtest.tsx`
  - `packages/ui/src/components/ai-panel-attachments.vtest.tsx`
  - `tests/e2e/tauri/chat-attachments-per-message.e2e.ts`
  - `tests/e2e/tauri/add-to-chat-one-pane.e2e.ts`
  - `packages/ui/src/components/selection-escape.vtest.tsx`
  - `packages/ai/src/secret-scrub.test.ts`
  - `packages/ai/src/secret-vault.test.ts`
  - `apps/desktop/src/lib/ai-secrets.test.ts`
  - `packages/ui/src/composables/desktop-ai-secrets.vtest.ts`
  - `packages/ui/src/components/preview-held-address.vtest.tsx`
  - `tests/e2e/tauri/ai-secrets-stay-home.e2e.ts`
  - `tests/e2e/tauri/bugbash/context-usage-ignores-attachments.e2e.ts`
files:
  - packages/ui/src/components/ai-panel.tsx
  - packages/ui/src/components/ai-elements/context.tsx
  - packages/ui/src/composables/ai-context.ts
  - packages/ui/src/composables/create-ai-drafts.ts
  - packages/ai/src/slash-commands.ts
  - packages/ai/src/secret-forms.ts
  - packages/ai/src/secret-scrub.ts
  - packages/ai/src/secret-vault.ts
  - apps/desktop/src/lib/ai-commands.ts
  - apps/desktop/src/lib/skill-discovery.ts
  - apps/desktop/src/lib/selection-shortcut.ts
  - apps/desktop/src/lib/dnd.ts
start: workspace
allows: [ai-mock]
steps:
  - 1 packages/ui/src/components/ai-panel.tsx#selectMention
  - 2 packages/ui/src/composables/create-app-state.ts#addSelectionToContext
  - 5 packages/ui/src/components/ai-panel.tsx#onClick={() => props.onRemoveContext?.(item.id)}
  - 6 packages/ui/src/components/ai-panel.tsx#if (open) setOpened((n) => n + 1);
skip:
  - 4 a file dropped from outside the window needs a second program
---

## Objetivo do usuário
Dar ao chat exatamente o contexto certo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. No composer, **digitar `@`** → a lista de menções aparece (arquivos, pastas e a raiz "workspace"); **selecionar um arquivo** → o token é inserido e um chip de contexto aparece.
2. **Selecionar texto no editor e pressionar `Ctrl+L`** (ou "Add to chat" no menu da árvore) → um chip com a seleção é anexado.
3. **Digitar `/`** → a lista de comandos e skills aparece; **digitar `$`** → a lista de skills aparece; se as skills ainda não carregaram, ela abre sozinha quando chegam. **Pressionar Escape** numa busca sem resultado fecha a busca e mantém o texto.
4. **Soltar um arquivo sobre o composer** → um chip é adicionado (as regras de aceite do arrastar ainda não foram totalmente conferidas).
5. **Clicar no × do chip** ("Remove from context") → o item é desanexado; apagar o token `@` do texto remove o item correspondente. Um arquivo aberto e também mencionado tem um chip só: depois do ×, ele não é enviado, e o texto digitado fica. Um desenho anexado é enviado também quando é o arquivo aberto.
6. No anel de contexto ("{percent}% context"), **abrir o popover** → a distribuição mostra "System prompt", "Tool definitions", "Attached context", "Conversation" e "Total (estimated)". O total é o do botão, e muda na hora com um anexo, uma menção, o modo, um servidor, o modelo ou o chat. Com um modelo de assinatura, as ferramentas são 0: elas não vão no pedido.
7. Variações: rótulos gêmeos são deduplicados com sufixo numérico; enviar durante o streaming enfileira a mensagem com o selo "Queued" e um × para cancelar; outras enviadas depois esperam atrás dela, cada uma com o seu; a mensagem leva os itens que tinha ao ser enviada, também enquanto espera, e o que se anexa depois é da próxima. A menção sai junto com a mensagem; o arquivo anexado pela árvore continua no chat.
8. Variação: **anexar um arquivo e ir para outro chat** → os chips e o "Context usage" são os do chat na tela, e um chat novo começa sem anexos. Ao voltar (outra aba, "Outline", painel escondido, histórico), os anexos continuam lá; excluir o chat os descarta. Um arquivo que ainda estava sendo lido vai para o chat em que foi escolhido.
9. Variação: **enviar uma mensagem com um documento aberto que tem uma chave** → a chave não vai no pedido: no lugar dela vai um marcador. A conversa mostra o texto real, sem nenhum aviso. Quando o assistente altera o documento, a chave continua no arquivo, igual.

## Senhas e chaves
Antes de cada pedido, o aplicativo troca as senhas e chaves que reconhece por um marcador (`[secret-…]`) e põe o valor real de volta quando o assistente escreve num arquivo. A troca vale para todo texto que vai ao provedor de IA: o documento aberto (também o que não foi salvo), a mensagem, o histórico, as instruções, as skills, os nomes de arquivos, os resultados das ferramentas e os textos do índice de busca.

O que é reconhecido, e só isto:
- **Uma chave com começo próprio:** `sk-`; GitHub (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`); GitLab (`glpat-` e os outros `gl…-`); Stripe (`sk_live_`, `sk_test_`, `rk_live_`, `rk_test_`, `whsec_`); npm (`npm_`); Slack (`xox…-`, `xapp-`, `xwfp-`); Google (`AIza`, `GOCSPX-`); AWS (`AKIA`, `ASIA`); Hugging Face (`hf_`); SendGrid (`SG.`); PyPI (`pypi-`); DigitalOcean (`dop_v1_`, `doo_v1_`, `dor_v1_`); Shopify (`shpat_`, `shpca_`, `shppa_`, `shpss_`); Linear (`lin_api_`); Notion (`ntn_`). Também colada a um nome por `_` (`OPENAI_sk-…`) e depois de um `\n` escrito, como num texto JSON.
- **Um JWT** (`eyJ….….…`), `Bearer` seguido de um token, e um bloco de chave privada (`BEGIN … PRIVATE KEY`).
- **Um valor com um nome antes:** `api_key`, `secret`, `token`, `password`, `passwd`, `pwd`, `private_key`, `secret_access_key`, `secret_key`, `secret_key_base`, ou um nome que termina assim (`DB_PASSWORD`, `clientSecret`, `AWS_SECRET_ACCESS_KEY`, `JWT_SECRET_KEY`), seguido de `:` ou `=`. O nome pode estar entre aspas (`"password": "…"`, `'api_key' => '…'`). O valor tem 8 caracteres ou mais, com letra e número juntos ou com um símbolo; entre aspas, ele vai até a aspa que fecha. Sem aspas, o símbolo precisa estar entre letras (`correct!horse`); só depois de `password`, `passwd` ou `pwd` ele também conta no começo ou no fim (`Swordfish!`, `#swordfish`). Só de letras minúsculas, ele conta quando o nome é de senha e o valor está entre aspas, ou o nome está em maiúsculas (`PASSWORD=…`). Com `api_key`, `secret`, `token` ou `password` sozinhos e sem aspas, um valor de 12 caracteres ou mais conta mesmo quando é só de letras. Também entre parênteses (`(DB_PASSWORD=…)`), com ou sem espaço antes do `)`, sem aspas.
- **Em Markdown,** o mesmo valor depois de um nome em negrito, em itálico ou em código (`**Password:** …`, `**Password**: …`, `__Password:__ …`, `` `password`: … ``), também com três marcas (`***Password***: …`, `___Password___: …`) e com `~~` ou `==` em volta do nome, também com o dois-pontos dentro (`~~Password:~~ …`, `==Password:== …`), e na célula seguinte à do nome, numa linha de tabela que começa com `|` e tem espaços em volta dos dois (`| Password | … |`). Na célula, o valor pode vir entre as mesmas marcas dos dois lados (`**`, `__`, `~~`, `==`, `***`) ou com um sinal escapado (`\*`). Fora da tabela, `Password: ==…==` conta como `Password: **…**`.
- **A senha de uma linha de conexão** (`Server=…;Password=…;Database=…`): depois de `password`, `passwd` ou `pwd` e de `=`, em qualquer lugar da linha, com maiúsculas ou não, quando a mesma linha tem outro nome de conexão antes de um `=`, separado por `;`. São eles: `server`, `host`, `data source`, `address`, `addr`, `network address`, `server name`, `host name`, `user`, `user id`, `user name`, `uid`, `database`, `database name`, `initial catalog`, `port`, `dsn`, `driver`, `provider`, e os do Azure (`AccountName`, `DefaultEndpointsProtocol`, `Endpoint`, `BlobEndpoint`, `EndpointSuffix`, `SharedAccessKeyName`, `EntityPath`). O valor tem 8 caracteres ou mais, sem espaços, também só de números ou só de letras minúsculas, e vai até o `;`; entre aspas ou chaves (`PWD={…}`), até a que fecha. Um lugar para preencher, uma chamada (`read(…)`) e um texto só de letras que termina num desses nomes (`MyPassword`) ficam. Numa linha assim, `AccountKey=` e `SharedAccessKey=` também contam.
- **A senha dentro de um endereço** (`https://nome:…@site`, também `postgres://`, `mongodb+srv://`, `redis://`, `amqp://`). Só a senha sai; o resto do endereço vai como está.

Quando o assistente recebe só um pedaço de um arquivo (o resultado de uma busca, um texto selecionado), o aplicativo lê antes o arquivo ou o documento inteiro. Assim, um valor sem o seu nome, ou cortado ao meio, também sai. Um texto selecionado na visualização não tem as marcas do Markdown ou do AsciiDoc (`|`, `` ` ``, `**`): quando ele não está igual no documento, sai cada valor do documento que aparece nele como palavra inteira, e a parte de um valor que está no começo ou no fim da seleção. Uma palavra comum que também é parte de uma senha (`admin`, com `admin2026!x` no documento) vai como está quando também aparece fora dela, e uma edição do assistente com essa palavra não muda a senha. Já uma senha inteira selecionada sai, mesmo que a mesma palavra apareça em outro lugar do documento.

Se o arquivo mudou depois que o índice foi feito, ou não existe mais, o que pode ser o começo de um valor no fim do pedaço não vai; o fim de um valor no começo do pedaço ainda pode ir.

Uma chave que já foi vista é reconhecida em qualquer lugar, também colada a letras. Um valor que foi visto com um nome também é reconhecido depois sem o nome, com um limite: ele precisa ter um pedaço de 8 letras e números juntos, ou um símbolo (`! @ # $ % ^ & ?`) junto com número ou com maiúsculas e minúsculas; e, com menos de 12 caracteres, ser uma palavra inteira. Uma palavra, um nome ou um caminho comum (`swordfish`, `correct-horse-battery`, `Summer2026`) sai só onde tem o nome antes.

O que parece uma senha e vai como está, porque não é:
- um lugar para preencher (`<your-password>`, `${PASSWORD}`, `{{ token }}`, `process.env.X`, `****`, `YOUR_API_KEY`, `changeme`), e a própria palavra num endereço de exemplo (`https://user:pass@host`);
- um tipo ou uma chamada em código (`password: string`, `token = getToken()`);
- um texto com espaços (`"password": "Enter your password"`), uma versão, uma data, uma cor, um caminho, um nome de arquivo, um e-mail.

O que não é reconhecido:
- Qualquer outra senha ou chave vai como está: uma senha com espaços ou com menos de 8 caracteres, também numa linha de conexão; uma só de números sem aspas ou só de letras minúsculas sem aspas (`password: swordfish`), a não ser numa linha de conexão; uma com outro nome antes (`senha: …`, `passphrase=…`); e um `pwd` que começa como uma pasta (`PWD=/home/…`).
- Sem aspas, um valor só de letras que começa com `$`, `!`, `&` ou `*` (`$wordfish` é igual a uma variável, e os outros a uma marca de YAML), que termina com `*` (o negrito do Markdown), ou que termina com símbolo e parece um nome de código (`form.word!`, `userWord!`); e um valor sem nenhuma letra (`12345!678`).
- `AccountKey` e `SharedAccessKey` fora de uma linha de conexão.
- Num texto selecionado na visualização, um valor que ela mostra de outro jeito: com `--`, `...` ou `&amp;`, que viram outro sinal, ou marcado com `==`. Com o nome antes ele é trocado; sem o nome, não.
- A senha de um arquivo `.netrc`, a de um elemento XML (`<password>…</password>`), a de `Authorization: Basic …`, e a que está entre aspas triplas.
- No servidor MCP do Markdraw, um valor sozinho que aparece antes do seu nome, quando o arquivo lido tem mais de 8 MB, quando o nome vem depois de uma linha de mais de 1 MB, ou quando o nome vem depois do primeiro 1 MB do documento aberto. Ele é trocado ao lado do nome e depois dele.
- Um provedor que é um programa do computador (Claude Code, Codex, Grok, Antigravity) recebe o pedido com os marcadores, mas é um programa: ele pode ler os arquivos por conta própria, e o que ele lê não passa por esta troca.
- Um servidor MCP recebe o marcador, nunca o valor real, e o cartão de aprovação mostra o que será enviado. Se o servidor grava arquivos, é o marcador que ele grava.

Um endereço numa resposta, num raciocínio ou num plano pode ter sido pedido por um texto de fora, para levar uma chave embora. Por isso:
- Dentro de um endereço, o chat mostra e abre o marcador, nunca o valor real. No resto do texto, mostra o valor real.
- O chat não carrega sozinho uma imagem de outro lugar: mostra o texto dela e o endereço, como um link.
- Num plano salvo ou num chat exportado, a chave dentro de um endereço `http:` ou `https:` vira "[hidden secret]".

São duas barreiras, e cada uma faz uma coisa:
- **A que impede o envio é a da visualização.** Nada de um documento carrega sozinho de um endereço de outro lugar que tem uma senha ou chave: no lugar aparece um aviso com o endereço, sem a chave, e o botão "Load anyway". Ela vale para Markdown, AsciiDoc e a página de um arquivo HTML, escritos pela pessoa, pelo assistente ou por um servidor. Um desenho do Excalidraw é mais restrito: nada do arquivo carrega de um endereço, com ou sem chave. Um diagrama Mermaid que o assistente desenha nele passa antes pela regra dos diagramas: com uma senha ou chave, nada é desenhado, e o assistente recebe o motivo, com o marcador da senha ou chave e nunca o valor; sem nenhuma, uma imagem do diagrama ainda pode carregar. Veja `editing-and-preview/preview-modes-and-find.md`.
- **A do assistente evita o erro mais comum.** Ele não grava uma chave num endereço `http:` ou `https:` de um site para o qual aquele arquivo ainda não a enviava: a ferramenta recusa e diz qual é o site. Trocar `http` por `https`, mudar um parâmetro ou mover o endereço no mesmo arquivo é permitido. Ela não reconhece um endereço escrito de outro jeito (`//site`, uma entidade, um atributo de AsciiDoc); esses casos ficam para a primeira.

O que nenhuma das duas faz:
- impedir que a pessoa abra um link que tem a chave;
- impedir que uma página HTML com um script próprio envie um texto que está em outro ponto da página;
- olhar os arquivos ao lado de uma página HTML: um `.css`, um `.js` ou outro `.html` que ela mostra num quadro;
- num script ou num diagrama, reconhecer `token = …`, `"password": "…"` ou `DB_PASSWORD=…` como uma chave: ali isso costuma ser só código. A senha dentro de um endereço conta. Uma senha ou chave que o aplicativo já viu é reconhecida em qualquer lugar do script ou do diagrama, com ou sem endereço, e ele espera pelo clique. Num script há uma exceção: um valor só de letras que parece código (`lexer.nextToken`) precisa estar num endereço. Num diagrama não há: depois que o aplicativo leu `token: authorization_code`, um diagrama com `authorization_code` espera pelo clique. Uma chave que o aplicativo ainda não viu, com um começo próprio (`sk-`, `ghp_`, `AKIA` e as outras da lista), é reconhecida em qualquer lugar de um diagrama e, num script, quando há um endereço junto; `Bearer` seguido de um token precisa do endereço nos dois. Um script que monta a senha aos pedaços não é reconhecido;
- impedir que um diagrama Kroki com um `token = …` ou um `Bearer …` que o aplicativo ainda não viu, sem endereço, vá para o serviço que o desenha.

Os valores ficam só na memória. Depois de reiniciar o aplicativo, um marcador de uma conversa antiga aparece como "[expired secret]", e o assistente não consegue gravá-lo num arquivo.

9. Variação: **enviar logo depois de escolher um arquivo com `@`** → a mensagem espera com o selo "Queued" e "Reading {nome}", também sem resposta em curso, e sai com o arquivo quando ele foi lido. As mensagens saem na ordem em que foram enviadas. Se a leitura falha ou passa de 10 s, a mensagem fica, diz "Failed to read {nome}" e segura as de trás: **"Send anyway"** a envia sem o arquivo, e o × a tira da fila. Uma mensagem que disse que falhou nunca sai sozinha: se o arquivo volta (o documento é aberto de novo, ou o arquivo é anexado outra vez), o aviso some, o arquivo aparece como pronto e o botão vira **"Send"**, que a envia com o texto daquele momento. Se o documento abre vazio, ou é fechado de novo antes do clique, o aviso continua.
10. Variação: **enviar durante uma resposta e trocar o documento aberto** → a mensagem leva o documento que estava aberto quando foi enviada, com o texto que ele tem quando ela sai (o da tela, também sem salvar; se foi fechado, o do disco; renomeado, é o mesmo). Um rascunho salvo enquanto a mensagem espera é o mesmo documento. Também vale para um arquivo fechado que é renomeado ou movido no Markdraw enquanto a mensagem espera. Se o arquivo sumiu, vale a regra do passo 9. "Regenerate" e "Edit and resend" seguem a mesma regra (ver `ai-edit-resend-and-regenerate`).
11. **Clicar no × de um arquivo na linha de uma mensagem que espera** ("Remove {nome} from the message") → ela sai sem ele, e a menção fica como texto. O × dos chips do campo ("Remove from context") não muda as mensagens que esperam.

12. Variação: **sem nenhum chat aberto, "Add to chat" num arquivo da árvore** → um chat abre, a mensagem enviada nele espera o arquivo, e o arquivo fica nesse chat, mesmo com outro na tela quando a leitura termina.
13. Variação: **selecionar texto no editor ou na prévia** → o botão "Add to chat" aparece junto do texto, com um painel ou com dois, e anexa a seleção. `Escape` tira o botão e a seleção. O resultado marcado por um passo da busca não mostra o botão. O botão acompanha o fim do texto quando o painel rola, o divisor ou a janela muda de tamanho, ou a barra lateral abre e fecha; se o fim sai da área visível do painel, o botão some e não entra na ordem de `Tab`, e volta com o mesmo texto quando ele torna a aparecer. Uma mudança do arquivo no disco ou na outra aba tira só o botão do texto que mudou, sem apagar o de uma seleção da prévia ou do outro painel.
14. Variação: **abrir um documento vazio** → ele não tem chip, pois não vai com a mensagem; o chip chega com a primeira letra digitada no documento, sem tirar o foco do chat.
15. Variação: **digitar `@` numa pasta com muitos arquivos** → a lista mostra as pastas abertas e até 50 arquivos, rola com as setas e diz quantos faltam ("5 more. Type to narrow the list.").

## Resultado esperado
Menções, seleção, comandos e skills entram como chips de contexto, na ordem textual, e vão só com a mensagem e o chat para os quais foram anexados. O arrastar-e-soltar sobre o composer é a parte ainda não confirmada.
