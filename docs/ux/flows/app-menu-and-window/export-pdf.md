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
  - `packages/ui/src/lib/paper-width.vtest.ts`
files:
  - packages/ui/src/components/toolbar.tsx
  - packages/core/src/command-palette.ts
  - apps/desktop/src/lib/menu.ts
  - packages/ui/src/composables/create-app-state.ts
  - packages/ui/src/components/html-preview.tsx
  - packages/ui/src/components/preview.tsx
  - packages/ui/src/styles/index.css
  - packages/ui/src/styles/asciidoc.css
  - packages/ui/src/lib/paper-width.ts
  - apps/desktop/src/app.tsx
  - apps/desktop/src-tauri/src/lib.rs
  - apps/desktop/src-tauri/src/html_preview.rs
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
8. Variação: **com o documento ainda incompleto** (um texto que acabou de ser digitado, uma imagem carregando, um diagrama do Mermaid ou da rede sendo desenhado, em qualquer um dos painéis) → a exportação espera por ele. Se a espera passar de um instante, o aviso "Exporting “notes.md”…" aparece. Um segundo pedido nesse tempo não faz nada.
   - **Se algo não ficar pronto em 5 segundos, ou não puder ser carregado** → o documento é impresso assim mesmo, e um aviso diz o que falta: o último texto digitado, imagens ou diagramas.
   - **Editar o texto durante a espera** → sai o texto novo.
   - **Fechar a aba ou mostrar outro documento no painel durante a espera** → nada é impresso, e o aviso "Nothing was exported" aparece.
9. Variação: **com o tema escuro** → o papel sai em cores claras, igual ao do tema claro, e a tela não muda. Um diagrama do Mermaid é desenhado de novo em cores claras, só para o papel; a busca, a seleção e o visualizador de diagramas continuam só com o desenho da tela. Se esse desenho não ficar pronto a tempo, sai o escuro com as cores invertidas, menos as das imagens dentro dele. No Linux, uma imagem posta pelo Mermaid como forma do diagrama (`@{ img: … }`) também sai invertida nesse caso. Um SVG que a pessoa escreveu em `<div class="mermaid">` mantém as cores dele.
10. Variação: **com um arquivo `.html` no preview** → a página imprime a si mesma, inteira, com os estilos dela, no diálogo de impressão do sistema. Com a tela dividida, o outro painel não sai; e, quando o documento exportado é o outro, a página `.html` é que não sai.
   - **Se a página não terminar de carregar em 5 segundos** (uma imagem, uma fonte, um script ou um quadro que nunca responde) → ela para de carregar e é impressa como está, com o aviso de que não está completa no papel. O texto que viria depois de um script que não chegou não sai.
   - **Com a página já carregada, um pedido dela ainda aberto** (um `fetch`, um `EventSource`, uma imagem nova) é interrompido na hora de imprimir, sem aviso: no Linux ele seguraria a impressão para sempre. Uma página que se atualiza sozinha fica parada depois disso, até ser aberta de novo.
   - **Uma imagem que a página só carrega quando aparece na tela** (`loading="lazy"`) é pedida antes de imprimir, e a impressão espera por ela dentro dos mesmos 5 segundos. Se uma imagem não chegar nesse tempo, ou não puder ser carregada, a página é impressa assim mesmo, com o aviso de que faltam imagens. Depois da impressão, também se a pessoa a cancelar, a imagem que não chegou carrega quando a pessoa rola até ela, também se a página trocou o endereço dela durante a espera. Uma página que se recarrega sem parar também sai depois dos 5 segundos, com o aviso. Um vídeo, um quadro (`iframe`) ou uma fonte que ainda não carregou não é pedido nem esperado, e o aviso não fala dele.
   - **Editar a página durante a espera** → sai a página nova, também quando as imagens chegam logo depois da última tecla. Se a pessoa digitar sem parar até o fim dos 5 segundos, sai a página de antes, com o aviso de que ela não está completa. Se o texto novo tiver uma senha ou chave num endereço, sai só o aviso da tela, e nada desse endereço é carregado.
   - **Com a página retida por ter uma senha ou chave num endereço** → sai o aviso que está na tela, sem o botão, e nunca o código da página. Isso vale também depois de "Load anyway" quando a página não pode imprimir a si mesma: o clique vale para a tela, não para o papel.
   - **Uma página que se reescreveu depois de carregada** (`document.open()`, com ou sem `document.close()`) não responde mais ao app: sai o código-fonte, com o aviso.
   - **No macOS** a página é aberta de novo para o papel, numa janela escondida, e é ela que se imprime lá, inteira, com os estilos, as imagens e as fontes dela. Como ela abre de novo, o que a pessoa fez dentro dela — texto digitado num campo, rolagem, botão que abriu — não aparece no papel; ela sai limpa, no mesmo endereço em que estava na tela. Se a folha não abrir, ou se o sistema não puder imprimir, sai o código-fonte, inteiro, com o aviso "“page.html” is printed as source text". O mesmo acontece quando um link levou o quadro para um site.

A ação não tem um atalho de teclado.

O que é mais largo que a folha se ajusta a ela, sem barra de rolagem:

- **Fórmula:** quebra depois dos seus operadores. Uma parte que não tem onde quebrar, como uma fração ou uma matriz, fica menor só ela; o texto do documento mantém o tamanho.
- **Tabela:** cada coluna recebe o que precisa, e uma palavra curta não quebra. Quando nem as palavras mais longas cabem juntas, as colunas pequenas ficam inteiras e as grandes dividem o resto da folha. Uma fórmula numa célula cabe na coluna dela. Uma tabela com mais de 100 colunas ou 20.000 células sai com colunas iguais.
- **Imagem em tamanho original e diagrama:** encolhem, também um desenho do Kroki cujo SVG não tem `viewBox`.
- **Links e valores longos das propriedades:** quebram.

Com a tela dividida, cada documento se ajusta ao seu painel.

## O que ainda não sai inteiro
- **Uma caixa com rolagem própria**, escrita em HTML no documento ou dentro de um arquivo `.html`: sai só a parte visível.
- **O que não ficou pronto em 5 segundos**: uma imagem sai em branco, e um diagrama da rede (PlantUML e outros do Kroki) sai como "Rendering diagram...". O aviso diz o que faltou.

## Resultado esperado
O PDF aparece no caminho escolhido. O diálogo é nativo, por isso o fluxo é parcial: o teste do app imprime a página em arquivo, sem o diálogo, e conta as palavras.
