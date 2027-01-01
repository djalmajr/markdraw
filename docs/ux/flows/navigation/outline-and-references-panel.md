---
id: outline-and-references-panel
name: Painel de outline e referências
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - `notes.md` aberto
walkable: yes
coverage:
  - `packages/ui/src/components/toc-panel.vtest.tsx`
  - `packages/ui/src/components/backlinks-list.vtest.tsx`
  - `packages/ui/src/components/preview.vtest.tsx:281`
  - `apps/desktop/src/lib/workspace-indices.test.ts`
  - `packages/ui/src/components/desktop-references.vtest.tsx`
  - `tests/e2e/tauri/references-follow-the-save.e2e.ts`
  - `packages/ui/src/components/desktop-folders-apart.vtest.tsx`
  - `tests/e2e/tauri/folders-apart.e2e.ts`
  - `packages/core/src/include-scan.test.ts`
  - `packages/core/src/include-parity.test.ts`
  - `tests/e2e/tauri/references-includes-and-duplicates.e2e.ts`
  - `packages/core/src/outline-toc.test.ts`
  - `packages/ui/src/components/outline.vtest.tsx`
  - `tests/e2e/tauri/outline-titles.e2e.ts`
  - `packages/ui/src/components/toc-panel-button.vtest.tsx`
  - `tests/e2e/tauri/outline-button-expand-all.e2e.ts`
  - `packages/ui/src/components/panel-close-focus.vtest.tsx`
  - `tests/e2e/tauri/panel-tab-close-keeps-keyboard.e2e.ts`
files:
  - packages/ui/src/components/toc-panel.tsx
  - packages/ui/src/components/backlinks-list.tsx
  - packages/ui/src/components/right-panel-tabs.tsx
  - packages/ui/src/components/preview.tsx
  - packages/core/src/backlinks.ts
  - apps/desktop/src/lib/workspace-indices.ts
  - packages/core/src/right-panel-tabs.ts
---

## Objetivo do usuário
Navegar pela estrutura do documento e ver quem aponta para ele.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **alternar o painel direito** ("Toggle table of contents") → a aba "Outline" aparece no painel. O botão fica pressionado só quando o painel está aberto com a aba "Outline" na frente; com o painel aberto no chat ou nas referências, ele não está (MRK-416).
2. **Clicar num título do outline** → a prévia salta para esse título.
3. **Clicar na aba "References"** → a lista "Backlinks" mostra os documentos que linkam para o atual; sem referências, aparece "No other documents reference this file.".
4. No menu de níveis ("Show {n} Level"), **escolher outra profundidade** → a árvore de títulos se ajusta. No mesmo menu, **"Expand All" abre todos os títulos e leva o filtro ao nível 4**, o mais fundo do menu, com a marca indo para "Show 4 Level"; "Collapse All" recolhe sem mudar o nível (MRK-414).
5. **Escrever num outro documento um link para este e salvar** → ao voltar, a aba "References" já o lista; tirar o link e salvar → ele sai da lista. O mesmo vale para um arquivo mudado por outro programa.
6. **Rodar "Refresh Workspace" na paleta de comandos** → a aba "References" passa a seguir também os arquivos mudados sem que o sistema avisasse (uma pasta de rede, por exemplo); enquanto o app lê, a lista anterior continua na tela.
7. Variação: com **duas pastas abertas que têm o mesmo caminho** (`notes.md`), abrir o de uma delas → a aba "References" mostra só os arquivos que apontam para esse arquivo; **clicar em um deles** → abre o da pasta certa. Um link que não acha o arquivo na própria pasta, mas acha em outra pasta aberta, conta como referência do arquivo dessa outra pasta, como o clique no link; um link com `../` conta na pasta aberta em que ele chega. Um `include::` conta só na própria pasta, a única de onde a prévia o lê.
8. Variação: documento sem títulos mostra "No headings in this document", nunca ao mesmo tempo que a lista de títulos. Os títulos do outline mostram as palavras da prévia (sem marcas de Markdown, com a imagem pelo texto alternativo e a nota de rodapé fora), começam pelo título principal do AsciiDoc e, numa página `.html`, vêm do texto do arquivo.
9. **Incluir um arquivo de outro documento** (AsciiDoc `include::`, inclusive com atributo definido no próprio documento, numa célula de tabela, numa condição de uma linha e dentro de blocos de listagem, fonte, literal, passthrough e cercados; Markdown, só `<!-- include: … -->`) → a aba "References" do arquivo incluído mostra o documento que o inclui, como mostra um link. Um `include::` num `.md`, num bloco de comentário (`////`), escapado com `\` ou seguido de texto depois dos colchetes não conta. Atributos não sensíveis a maiúsculas/minúsculas, `:!nome:`, os atributos de lugar (`docname`, `docdir`, `docfile`, `docfilesuffix`) e condições que o documento sozinho não decide contam como verdadeiros.
10. Variação: quando **dois arquivos da lista têm o mesmo nome**, cada um mostra o caminho dentro da pasta aberta (e o nome da pasta aberta, se os caminhos também forem iguais, com a pasta de cima quando as duas pastas abertas têm o mesmo nome); o leitor de tela anuncia o mesmo. Sem nome repetido, a lista mostra só o nome do arquivo.
11. **Clicar num link para um título durante um "Refresh Workspace"** → se o índice já conhece o título, ele abre de imediato; título desconhecido é buscado depois da leitura, e quem trocou de documento antes não é levado de volta.
12. **"Reload document"** com o arquivo mudado no disco, sem aviso do sistema → o documento recarrega e a aba "References", os símbolos e os títulos passam a seguir o novo texto. Com alterações não salvas, o app pergunta antes: cancelar mantém o texto, confirmar recarrega do disco.
13. **Fechar uma aba do painel** — pelo ×, pelo botão do meio ou pelo menu da aba ("Close", "Close Others", "Close to the Right", "Close All") → o teclado fica na aba que passa para a frente, ou no documento do painel em uso quando o painel fecha; quem escrevia no documento, no chat ou no campo do renomeio fica com o teclado, e a pergunta de exclusão o segura enquanto está aberta (MRK-417).

## Resultado esperado
O outline dirige a rolagem e a lista de referências mostra quem linka para o documento, conforme o último texto salvo.
