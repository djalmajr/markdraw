---
id: export-pdf
name: Exportar o documento como PDF
persona: rushed
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - Um documento aberto
walkable: partial
coverage:
  - `packages/core/src/command-palette.test.ts:36`
  - `packages/ui/src/composables/desktop-export-pdf.vtest.ts`
  - `packages/ui/src/composables/create-app-state.vtest.tsx`
  - `apps/desktop/src-tauri/src/lib.rs`
  - `tests/e2e/tauri/export-open-pdf.e2e.ts`
  - `tests/e2e/tauri/export-whole-document.e2e.ts`
  - `packages/ui/src/styles/print.vtest.ts`
files:
  - packages/ui/src/components/toolbar.tsx
  - packages/core/src/command-palette.ts
  - apps/desktop/src/lib/menu.ts
  - packages/ui/src/composables/create-app-state.ts
  - packages/ui/src/styles/index.css
  - apps/desktop/src/app.tsx
  - apps/desktop/src-tauri/src/lib.rs
blocked: "it needs the save dialog of the system"
---

## Objetivo do usuário
Compartilhar um documento pronto como PDF.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **abrir o ⋯ e clicar em "Export PDF"** (ou executar "Export PDF" na paleta de comandos) → o diálogo de impressão do sistema abre.
2. **Escolher a impressora que grava em arquivo e o destino** → o PDF é escrito nesse caminho, com o documento inteiro: cada parágrafo, linha de tabela e linha de código uma vez, na ordem, sem folha em branco no fim. Nada da janela sai no papel: abas, botões, sumário, chat, busca e avisos ficam de fora.
3. Variação: sem arquivo aberto, a ação fica indisponível.
4. Variação: **com um PDF aberto no painel em uso** → a ação se chama "Save a copy…" ("Salvar uma cópia…", "Guardar una copia…") no ⋯, na paleta de comandos e no menu nativo. **Clicar nela** → o diálogo Salvar Como abre na pasta do PDF, com o nome dele. **Escolher o destino** → o arquivo escolhido é uma cópia exata do PDF como ele está no disco naquele momento, com o texto, os links e a nitidez do original. Nada é impresso.
   - **Cancelar o diálogo** → nada é gravado, e nenhum aviso aparece.
   - **Escolher o próprio PDF** → ele fica como estava.
   - **Trocar de aba, de documento ou de painel com o diálogo aberto** → a cópia é do PDF que foi pedido. Um segundo pedido nesse tempo não abre outro diálogo.
   - **O PDF sumiu ou não pode ser lido** → o aviso "Couldn't open “paper.pdf”" aparece, e nenhum arquivo é criado.
   - **O destino não aceita a cópia** (disco cheio, pasta sem permissão) → o aviso diz que o arquivo não pôde ser salvo e por quê. Um arquivo que já estava lá continua inteiro, com uma exceção: quando o sistema não deixa trocar o arquivo de uma vez, ele é regravado no lugar, e uma falha no meio (um disco que enche) pode deixá-lo vazio ou incompleto. Isso vale para um arquivo com mais de um hard link, um de outro dono, ou um em uma pasta que não aceita arquivos novos. O PDF original não é tocado em nenhum caso.
5. Variação: **com a tela dividida** → a ação é a do painel em uso. Com um PDF no outro painel, o papel tem só o documento exportado, na largura toda. Um documento ou uma imagem no outro painel sai ao lado, inteiro e sem ficar esmaecido.
6. Variação: **com uma imagem ou um desenho aberto** → a ação se chama "Export PDF" e imprime o que está na tela.
7. Variação: **em "Edit", ou com um arquivo de código aberto** → não há preview para imprimir, então sai o texto do editor, inteiro, em preto sobre branco, sem números de linha e sem as cores do código. O texto ainda não salvo também sai. Em "Edit & Preview" sai só o preview.

A ação não tem um atalho de teclado.

O que é mais largo que a folha se ajusta a ela, sem barra de rolagem: uma tabela sai como com "Wrap tables" ligado, com colunas iguais; uma fórmula quebra depois dos seus operadores; uma imagem em tamanho original e um diagrama encolhem; links e valores longos das propriedades quebram.

## O que ainda não sai inteiro
- **Uma fórmula larga que não tem onde quebrar** (uma fração, uma matriz, uma expressão entre `\left(` e `\right)`, linhas alinhadas): o documento inteiro encolhe para ela caber, até cerca de dois terços do tamanho do texto. Se ela passar de cerca de 1,4 vez a largura da folha, o fim dela, à direita, não sai. Dentro de uma célula de tabela, o que passar da borda da folha não sai. Com a tela dividida, o que passar do próprio painel fica escondido pelo outro. O mesmo limite vale para um diagrama do Kroki cujo SVG não tem `viewBox`.
- **Uma caixa com rolagem própria**, escrita em HTML no documento: sai só a parte visível.
- **Um arquivo `.html` no preview**: sai só a parte que está visível no painel. Em "Edit" sai o código-fonte inteiro.
- **Uma imagem que ainda está carregando** sai em branco, e **um diagrama que depende da rede** (PlantUML e outros do Kroki) sai como "Rendering diagram…". Os diagramas Mermaid são desenhados antes de imprimir.
- **Um texto que acabou de ser digitado** em "Edit & Preview" e ainda não chegou ao preview não sai.

## Resultado esperado
O PDF aparece no caminho escolhido. O diálogo é nativo, por isso o fluxo é parcial: o teste do app imprime a página em arquivo, sem o diálogo, e conta as palavras.
