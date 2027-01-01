---
id: preview-modes-and-find
name: Alternar modos de exibição e buscar texto
persona: rushed
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
  - `guide.adoc` aberto
walkable: yes
coverage:
  - `packages/ui/src/components/editor.vtest.tsx:90`
  - `packages/ui/src/components/editor.vtest.tsx:128`
  - `packages/ui/src/components/editor.vtest.tsx:299`
  - `packages/ui/src/components/preview.vtest.tsx:142`
  - `packages/ui/src/components/preview.vtest.tsx:154`
  - `packages/ui/src/components/preview-held-address.vtest.tsx`
  - `tests/e2e/tauri/ai-secrets-stay-home.e2e.ts`
  - `tests/e2e/tauri/document-stays-in-the-preview.e2e.ts`
  - `packages/ui/src/composables/document-controls.vtest.ts`
  - `tests/e2e/tauri/document-acts-on-itself.e2e.ts`
  - `packages/ui/src/components/preview-contained.vtest.tsx`
  - `tests/e2e/tauri/document-stays-in-its-area.e2e.ts`
  - `packages/ui/src/components/pane-view-find.vtest.tsx`
  - `packages/ui/src/components/pane-view-find-folder.vtest.tsx`
  - `packages/ui/src/components/pane-view-find-diagram.vtest.tsx`
  - `packages/ui/src/components/selection-escape.vtest.tsx`
  - `packages/ui/src/components/selection-escape-layers.vtest.tsx`
  - `packages/ui/src/composables/desktop-find-draft.vtest.ts`
  - `tests/e2e/tauri/bugbash/find-query-lost-on-unmount.e2e.ts`
  - `tests/e2e/tauri/bugbash/find-preview-after-edit.e2e.ts`
  - `tests/e2e/tauri/bugbash/find-preview-escape.e2e.ts`
  - `packages/core/src/include-path.test.ts`
  - `packages/core/src/includes.test.ts`
  - `packages/ui/src/components/preview-include-notice.vtest.tsx`
  - `tests/e2e/tauri/include-stays-in-the-folder.e2e.ts`
  - `tests/e2e/tauri/rare-links-and-images.e2e.ts`
  - `packages/ui/src/components/toolbar-mode-while-reading.vtest.tsx`
  - `packages/ui/src/components/pane-view-reading-no-editor.vtest.tsx`
files:
  - packages/ui/src/components/toolbar.tsx
  - packages/ui/src/composables/create-app-state.ts
  - packages/ui/src/components/editor.tsx
  - packages/ui/src/components/editor-toolbar.tsx
  - packages/ui/src/components/preview.tsx
  - packages/ui/src/components/html-preview.tsx
  - packages/ui/src/lib/held-address.ts
  - packages/ui/src/lib/html-fragment.ts
  - packages/ui/src/lib/app-elements.ts
  - packages/ui/src/components/search-overlay.tsx
  - packages/ui/src/composables/create-search-state.ts
  - packages/ui/src/components/pane-view.tsx
  - packages/ui/src/components/selection-popover.tsx
  - packages/ui/src/components/pane-splitter.tsx
  - packages/core/src/editor-prefs.ts
  - packages/core/src/include-path.ts
  - packages/core/src/includes.ts
  - packages/core/src/include-notice.ts
  - packages/core/src/include-select.ts
  - packages/ui/src/lib/include-notice.ts
---

## Objetivo do usuário
Ler com conforto e localizar um trecho num documento longo.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. Na barra de ferramentas, **clicar em "Edit & Preview"** → vista dividida com editor e prévia.
2. **Arrastar o divisor** → a proporção muda; **dar duplo clique no divisor** → volta à proporção padrão.
3. **Ligar "Sync scroll"** na barra do editor → os dois painéis rolam juntos.
4. **Pressionar `Ctrl+F` no editor** ("Find in editor") e digitar um termo → as ocorrências são destacadas, sem sobrepor umas às outras (`aaa` com `aa` dá uma ocorrência, `aaaa` dá duas).
5. **Pressionar `Ctrl+F` na prévia** → a busca destaca as ocorrências no documento renderizado, sem repetir letras nem mudar o texto, e dá a mesma contagem da barra do editor para o mesmo texto, com ou sem maiúsculas, com acentos ou com `İ`.
6. Variação: no modo somente prévia, a barra do editor some.
7. Variação: na barra de busca do editor ou da prévia, **clicar em "Ignore case" ou "Ignore accents"** → a opção muda, as ocorrências são refeitas, e o leitor de tela diz se ela está ligada. As duas começam ligadas.
8. Variação: **abrir um documento com uma imagem de outro site cujo endereço tem uma senha ou chave** → a imagem não carrega. No lugar dela aparece "Not loaded: this address has a password or key in it.", o endereço com "[hidden secret]" no lugar da chave e o botão "Load anyway". **Clicar no botão** (ou `Tab` e `Enter`) → a imagem carrega, e continua assim até o aplicativo fechar. Vale também para vídeo, estilo, SVG e para um diagrama que tem uma chave ou uma senha que o aplicativo já viu, com endereço ou não. Num arquivo HTML, o aviso fica no lugar da página inteira. Quando o botão libera mais de um endereço, o aviso lista cada endereço diferente, até 5, e diz quantos ficaram de fora ("And 2 more."). Um endereço comprido é cortado, mas o site dele fica sempre à vista. O aviso só mostra um endereço quando ninguém pode ter dúvida sobre o site: ele é o valor inteiro de um atributo que carrega um endereço (ou um item inteiro de um `srcset`) e está escrito por inteiro, começando com `http://` ou `https://` e com o site sem nenhum código. Um item de `srcset` relativo à pasta da página também aparece, com `./` na frente quando começa com um nome, para que uma pasta `site.com` não pareça um site; mas só quando a página não tem `<base>` de nenhum tipo. Todo o resto entra só na conta, sem aparecer: o que está num script, num estilo, num diagrama ou numa página dentro da página, um endereço sem `https:` como `//site/imagem.png`, um site com códigos (`%2F`, `&sol;`) e um endereço relativo numa página com `<base>`. Numa página que pode executar um script, nenhum endereço aparece, porque o script pode mudar qualquer endereço depois. Isso vale para uma página com `<script>`, com um atributo que começa com `on` (como `onclick`), com um endereço `javascript:`, com uma página dentro dela (`srcdoc` ou `data:`) ou com `<noscript>`. Na dúvida, o aviso não mostra. Limite aceito: um quadro (`<iframe>`) com um arquivo da pasta não conta como script, mesmo que esse arquivo tenha um. Sempre que algo entra só na conta, o aviso diz "There may be others that this list does not show."; quando nada pode aparecer, ele mostra "[hidden secret]" e essa frase. Imagens sem chave no endereço, imagens da pasta e links não mudam. O PDF exportado mostra o aviso, sem o botão.
9. Variação: **clicar num link do documento**, também num mapa de imagem ou num desenho SVG → um endereço da web abre no navegador do sistema, um documento abre no app, e a janela nunca sai do app. Um link sem endereço não faz nada, e um formulário do documento não envia nada; um link `mailto:` ou `tel:` abre o programa do sistema, e nenhum outro esquema abre. Clicar numa imagem abre o menu de tamanho, e o tamanho escolhido fica enquanto a aba estiver aberta (também depois de digitar, trocar de aba e voltar, ou mudar a ordem das imagens), sem ser gravado no documento e com cada imagem de mesmo endereço mantendo o seu próprio.
10. Variação: **clicar num rótulo, numa opção ou num botão que o documento tem** → só o documento muda. Um rótulo marca a caixa do próprio documento, também com o mesmo documento aberto no outro painel. Um botão do documento não abre nada por cima do aplicativo, e o texto que ele abriria já aparece no lugar.
11. Variação: com uma busca aberta, **trocar de modo e voltar**, ou **abrir uma aba nova e fechá-la** → a barra volta com o termo, as opções e o mesmo resultado atual, e o documento não rola. Outro documento no mesmo painel mantém o termo e começa no seu primeiro resultado. A busca é do documento em que o termo foi digitado e vai com ele: **renomear ou mover o documento ou o diretório dele, ou salvar um rascunho numa pasta** → o termo e o resultado atual continuam. **Fechar a pasta em que esse documento está agora** apaga o termo e as opções e fecha as barras, também quando o painel já mostra outro documento ou uma aba nova, ou não está em uso. **Fechar um rascunho** apaga a busca feita nele. Uma busca feita num documento de uma pasta que continua aberta, ou num rascunho ainda aberto, fica, e as barras ficam com ela. Sem termo, as duas barras ficam se ainda há um documento na tela depois de a pasta fechar. Sem pasta e sem documento abertos, nenhuma barra fica aberta.
12. Variação: com a busca da prévia aberta, **editar o documento** → os destaques e o contador passam a ser os do texto novo, o resultado atual fica o mais próximo de onde estava, e a busca não rola a prévia. Com "Sync scroll" ligado, a prévia ainda acompanha o editor. Quando um diagrama termina de desenhar, o texto dele entra no contador, e o resultado atual não muda.
13. Variação: com a busca da prévia aberta, **clicar no texto e pressionar `Escape`** → a barra fecha. Cada `Escape` faz uma coisa só. Um menu, uma dica, um diálogo, uma paleta, a ajuda, uma imagem ou um diagrama ampliado fecha antes, e a barra do editor também, quando o foco está no editor. Com o botão "Add to chat" na tela, o primeiro `Escape` tira o botão e a seleção, e o segundo fecha a barra. O que está por cima do botão vem antes dele, e também a edição de uma mensagem e as listas do chat, e os campos da árvore, quando o foco está neles: o botão e a seleção ficam. Durante a composição de um texto (acentos, japonês), o `Escape` é da composição.
14. Variação: **abrir um documento AsciiDoc ou Markdown que inclui outros arquivos** → o texto dos arquivos da pasta aberta aparece no lugar de cada inclusão, também o de um arquivo que a pasta tem por um link do disco. Um caminho escrito que sai da pasta aberta não é lido, também numa inclusão dentro de um arquivo incluído, e o resto do documento aparece. Para usar um arquivo de fora, a pessoa abre a pasta de cima.
15. Variação: **abrir um documento com uma inclusão que não mostra texto** → no lugar dela há um aviso com o endereço, como está no documento, e o motivo: "Not included: the file was not found.", "Not included: this file is outside the open folder.", "Not included: the file includes itself." ou "Not included: this document has too many includes, or too much text in them.". O aviso não diz se um arquivo de fora existe. **Criar o arquivo que falta** → o texto dele toma o lugar do aviso. **Trocar o idioma** → o aviso muda com ele. No AsciiDoc, uma inclusão com `opts=optional` não mostra aviso, e `lines=`, `tag=` e `tags=` mostram só a parte pedida. O endereço pode ter um atributo, como `{partials}/intro.adoc`: o arquivo aparece, o Preview muda quando ele é salvo, e o aviso mostra `{partials}`, nunca o valor. Os limites são 64 níveis, 5.000 inclusões e 10 MB de texto incluído: o documento aparece até ali, com um aviso só. Limite aceito: numa tabela cujo separador de célula é uma letra ou um dígito, as inclusões que não mostram texto não seguem as mesmas regras das demais tabelas. O PDF exportado mostra os mesmos avisos.
16. Variação: **abrir um documento que tem estilo próprio** (`style`, SVG, `<dialog open>`) → o estilo vale, mas nada do documento aparece nem recebe um clique fora da área de leitura, e nada do sumário que ele escreve aparece fora da caixa do sumário. O painel de propriedades, as abas, a árvore e os botões da janela continuam livres. Uma classe escrita no documento só vale se é de um documento: avisos, tabelas, blocos do AsciiDoc, código, fórmulas, notas de rodapé e diagramas. As outras não têm efeito. Um papel de texto do AsciiDoc que só muda as letras (`[.uppercase]#texto#`, `[.italic]#texto#`, `[.font-mono]#texto#`) também vale. As classes de um diagrama do Mermaid levam um prefixo próprio no SVG e na folha dele, para que nomes como `hidden` ou `fixed` não recebam o estilo do aplicativo na tela, no papel nem na vista ampliada. No papel não há corte: o documento sai inteiro.
17. Variação: **clicar no sumário num título chamado "Root"**, ou com o mesmo documento nos dois painéis → a prévia do painel em uso vai para o título, que tem a mesma aparência dos outros. Um campo com uma lista de sugestões mostra a lista do próprio painel. Um título com "%" no nome escrito à mão (`[id=50%-off]`) também é alcançado, pelo sumário e por um link do texto.
18. Variação: **abrir um documento com algo mais largo que o texto** → o que não cabe rola para o lado na sua própria caixa, e o resto do documento fica parado. Um desenho do Kroki, um SVG escrito no documento e uma fórmula longa numa linha mantêm o tamanho. Uma caixa de largura fixa fica com a largura do texto, e o que ainda não couber nela rola. O Mermaid diminui até caber. Ao abrir o sumário ou mudar a largura da janela, vale a largura nova. O que cabe não muda, e o papel também não.
19. Variação: **abrir um arquivo cujo texto ainda está sendo lido** (a sessão voltou com a aba, ou o disco ainda não respondeu) → o botão do modo na barra mostra o modo em que o painel foi aberto, sem passar por "Preview" enquanto o texto não chega; o painel não monta um editor sobre um texto que ainda não existe — a área da prévia é que está na tela, e é nela que aparece o erro de um arquivo que não abriu. **Clicar em "Preview" durante a leitura** → o clique chega ao painel e vale: quando o texto chega, o documento abre em "Preview". A regra dos arquivos que só se leem vale para a barra também: imagem, vídeo, PDF e diagrama sem edição mostram "Preview" escolhido, com os outros modos desligados, lidos ou não.

## Resultado esperado
Os modos alternam sem perder conteúdo nem posição; a busca destaca os termos nos dois painéis.
