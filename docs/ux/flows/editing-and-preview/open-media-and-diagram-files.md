---
id: open-media-and-diagram-files
name: Ver imagens, PDF, Excalidraw e HTML
persona: novice
entry: "Markdraw (e2e) window, empty app data"
preconditions:
  - `apps/desktop/e2e/fixtures/sample-workspace` aberta como workspace
walkable: yes
coverage:
  - `packages/ui/src/components/preview.vtest.tsx:142`
  - `apps/desktop/src/lib/media-asset.test.ts`
  - `packages/ui/src/components/preview-media-notice.vtest.tsx`
  - `tests/e2e/tauri/document-with-media.e2e.ts`
  - `tests/e2e/tauri/save-leaves-media.e2e.ts`
  - `tests/e2e/tauri/unreadable-drawing.e2e.ts`
  - `tests/e2e/tauri/drawing-first-stroke-and-undo.e2e.ts`
  - `apps/desktop/src/components/drawing-takeover.test.ts`
  - `tests/e2e/tauri/ai-secrets-stay-home.e2e.ts`
  - `packages/ui/src/composables/desktop-drawing-files.vtest.ts`
  - `packages/ui/src/composables/desktop-drawing-panes.vtest.ts`
  - `apps/desktop/src/components/drawing-canvases.test.ts`
  - `packages/ui/src/components/drawing-notice.vtest.tsx`
  - `tests/e2e/tauri/changed-on-disk.e2e.ts`
  - `tests/e2e/tauri/drawing-follows-disk.e2e.ts`
  - `packages/ui-races/tests/drawing-follows-disk.tear.ts`
  - `tests/e2e/tauri/drawing-both-panes.e2e.ts`
  - `packages/ui-races/tests/drawing-both-panes.tear.ts`
  - `tests/e2e/tauri/media-keeps-its-zoom.e2e.ts`
  - `tests/e2e/tauri/bugbash/pdf-displays.e2e.ts`
  - `tests/e2e/tauri/window-policy.e2e.ts`
  - `apps/desktop/src/lib/window-policy.test.ts`
  - `apps/desktop/scripts/prepare-excalidraw-guest.test.ts`
  - `packages/ui/src/components/media-viewer.vtest.tsx`
  - `packages/ui/src/components/html-preview.vtest.tsx`
  - `tests/e2e/tauri/preview-has-no-commands.e2e.ts`
  - `tests/e2e/tauri/page-keeps-shortcuts.e2e.ts`
  - `apps/desktop/src/lib/image-address.test.ts`
  - `tests/e2e/tauri/image-names.e2e.ts`
  - `packages/ui/src/components/preview-local-files.vtest.tsx`
  - `tests/e2e/tauri/rare-links-and-images.e2e.ts`
  - `tests/e2e/tauri/media-only-from-open-folders.e2e.ts`
  - `tests/e2e/tauri/windows-keys-load-nothing-again.e2e.ts`
files:
  - packages/ui/src/components/media-viewer.tsx
  - packages/ui/src/components/html-preview.tsx
  - packages/ui/src/components/zoom-controls.tsx
  - packages/ui/src/composables/create-pan-zoom.ts
  - apps/desktop/src/components/excalidraw-frame.tsx
  - apps/desktop/src/components/drawing-files.ts
  - apps/desktop/src/components/drawing-join.ts
  - apps/desktop/src/components/drawing-notice.ts
  - apps/desktop/src/components/generate-drawing.ts
  - apps/desktop/src/lib/media-asset.ts
  - apps/desktop/src/lib/image-address.ts
  - apps/desktop/src-tauri/src/local_files.rs
  - packages/ui/src/lib/local-file-address.ts
  - packages/ui/src/lib/media-notice.ts
  - packages/ui/src/components/preview.tsx
---

## Objetivo do usuário
Conferir os recursos que moram ao lado das notas.

## Passos (cada passo é uma AÇÃO de UI + o resultado esperado)
1. **Abrir `media/sample.png`** → o visualizador de mídia mostra a imagem.
2. **Abrir `media/sample.pdf`** → o visualizador de PDF embutido mostra o documento.
3. **Abrir `diagramas/arquitetura/sketch.excalidraw`** → o editor Excalidraw embutido abre o diagrama.
4. **Abrir um arquivo `.html`** → o código-fonte editável aparece ao lado da prévia isolada ao vivo. Uma página com vídeo, ou cujo script toca um som, não derruba o app no Linux sem os plugins de mídia: o som não toca e o resto da página segue.
5. **Abrir um documento AsciiDoc ou Markdown com áudio ou vídeo** → o documento inteiro aparece e o app continua respondendo. No Linux sem os plugins de mídia do GStreamer, um aviso ocupa o lugar do áudio ou do vídeo e diz qual pacote instalar (o AppImage leva os plugins básicos com ele e toca WebM, MP3, FLAC, Ogg e WAV; um MP4 não toca nele, e o app oferece abrir no programa do sistema); nos outros casos, o player aparece sem aviso. Ao recarregar a janela com essa aba aberta, a aba volta e o app continua respondendo.
6. Variação: arquivo binário corrompido ou não suportado mostra o aviso de formato não suportado.
7. Variação: **com uma imagem, um PDF ou um desenho aberto, pressionar `Ctrl+S`** (na paleta de comandos: "Save") → nada muda na tela, e o arquivo continua no disco como estava. O desenho se salva sozinho logo depois de cada alteração, e `Ctrl+S` logo após desenhar mantém o que foi desenhado.
8. Variação: **abrir um `.excalidraw` que não pode ser lido ou cujo conteúdo não é um desenho** → um aviso ocupa o lugar do editor, com o motivo, e o arquivo continua no disco como estava. Depois de corrigido, o arquivo abre ao ser aberto de novo. Um `.excalidraw` vazio não é erro: abre como desenho em branco.
9. Variação: **desenhar e, logo em seguida, renomear ou mover o arquivo pela árvore, ou fechar a janela com a opção de sair do app ao fechar** → fica um só arquivo, com o último traço. Um desenho apagado pela árvore não volta.
   - Se o disco não aceita o último traço, ou a escrita não termina em 2 segundos, sair do app pergunta antes, com o nome do arquivo: veja `app-menu-and-window/toolbar-menu-and-native-menu.md`. Fechar a aba ou a pasta também pergunta: "Save and close" tenta de novo e, se o disco ainda recusa ou não responde em 2 segundos, não fecha, e o aviso diz o motivo; se o desenho já foi salvo com a pergunta aberta, fecha sem aviso; "Discard" fecha sem gravar.
   - O traço que não foi salvo só é esquecido quando a pessoa desiste dele pelo nome ("Discard", "Quit", "Use the one on disk" ou apagar o arquivo pela árvore do app). Depois de cada escrita que falha, o app tenta de novo a cada 5 segundos, também com outra aba na tela. **Ir para outra aba e voltar** → o desenho abre com os traços. Se outro programa mudou o arquivo nesse meio-tempo, a faixa da variação 10 pergunta.
   - Com o mesmo desenho nos dois painéis, fechar uma das abas não pergunta e não descarta nada: a outra aba continua com os traços.
   - Quando a escrita falha, demora mais de 1 segundo ou espera a escolha da variação 10, as abas do desenho ficam fixas nos dois painéis: abrir outro arquivo não toma o lugar delas. Elas continuam fixas depois de salvar. Uma gravação comum não fixa a aba do outro painel. Um desenho não salvo que ficou sem aba também entra na pergunta ao fechar a pasta e ao sair.
   - **Outro programa apaga o arquivo, ou renomeia a pasta dele, depois de uma escrita que falhou** → as novas tentativas não criam o arquivo nem a pasta de novo. Os traços continuam no app, e fechar a aba, fechar a pasta ou sair pergunta. Um traço novo, "Save and close" ou `Ctrl+S` grava o arquivo. Se ele voltar ao disco, as tentativas continuam.
   - O motivo de uma falha aparece em um aviso, uma vez por arquivo. Ele nunca toma o lugar de uma pergunta aberta: espera a resposta, e não aparece se o desenho já foi salvo. Se uma pergunta toma o lugar dele antes de a pessoa o fechar, ele abre de novo depois da resposta. Quando a pergunta era sobre o próprio desenho, ele só vem se uma nova tentativa falhar depois da resposta.
   - **Renomear, mover ou apagar o arquivo pela árvore enquanto uma escrita não termina** → o app espera até 2 segundos. Se ela não terminar, nada acontece com o arquivo, e a aba e os traços ficam. No "Rename", o campo continua aberto com o motivo; ao mover ou apagar, um aviso diz que o desenho não foi salvo porque o disco não respondeu. Vale também para o diagrama que o assistente está gravando. Depois que o disco responde, a mesma ação funciona.
10. Variação: **desenhar depois que outro programa mudou o arquivo do desenho aberto** → o traço não é gravado por cima. Uma faixa sobre o desenho oferece "Keep mine", "Use the one on disk" e "Save a copy…". "Keep mine" grava o desenho da tela, com os traços feitos depois da faixa. "Use the one on disk" sempre pergunta antes, porque os traços não voltam; se o arquivo não abre como desenho, o app diz o motivo e mantém o da tela. A faixa some sozinha quando o arquivo volta a ter o desenho anterior.
   - Com a faixa na tela, fechar a aba, fechar a pasta ou sair do app pergunta antes. Fechar uma de duas abas do mesmo desenho não pergunta.
   - Depois de "Use the one on disk", `Ctrl+Z` não traz de volta nada do desenho de antes: os passos de desfazer recomeçam no arquivo do disco. Exceção: se o arquivo do disco voltou a ser exatamente o diagrama gerado, sem nenhuma edição, ele conta como um diagrama novo do assistente, e `Ctrl+Z` traz de volta o desenho de antes.
   - **Outro programa muda o arquivo do desenho aberto, sem traço novo na tela** → o quadro mostra o arquivo novo sozinho, pouco depois, nos dois painéis, sem pergunta. A vista, o zoom e o tema continuam como a pessoa deixou; o fundo e a grade são os do arquivo, com a exceção abaixo. `Ctrl+Z` não traz de volta nada do desenho de antes. Várias mudanças seguidas terminam na última.
   - **A pessoa escolheu um fundo ou mexeu na grade, não desenhou nada depois, e outro programa muda o arquivo** → as formas são as do arquivo novo, sem pergunta. O fundo escolhido é gravado sozinho, sem precisar de um traço, então o do outro programa é o mais novo e aparece na tela. A grade escolhida fica na tela, e só nela, pois o app não a grava. O ajuste em que a pessoa não mexeu segue o arquivo. Um arquivo que não diz nada da grade não a desliga. "Use the one on disk" troca também a escolha da pessoa pelos ajustes que o arquivo tem.
   - **O arquivo muda no meio de um traço, ou com um texto sendo digitado no quadro** → o quadro espera. Se a pessoa desenhou algo, a faixa pergunta, como acima; se não desenhou nada, o quadro mostra o arquivo novo depois.
   - **O arquivo fica pela metade, vazio, deixa de ser um desenho ou some** → o quadro continua como estava, e nada é gravado. Quando o arquivo volta a ser um desenho, o quadro o mostra.
11. Variação: **dar zoom em uma imagem e arrastá-la, ou dar zoom em um PDF e rolar até uma página, ir para outra aba e voltar** → o zoom e a posição são os mesmos. Eles são da aba: a mesma imagem em dois painéis tem dois zooms. Uma imagem ou um PDF ajustado ("Fit to window", "Fit width") continua ajustado quando a janela ou o painel muda de tamanho.
12. Variação: **clicar em "Zoom in" em um PDF ajustado à largura** → a página passa da largura do painel, e o painel rola para os lados até as duas bordas dela. O ponto que estava no meio da vista continua no meio. "Fit width" volta à largura do painel, sem rolagem para os lados; uma página mais larga que a primeira também cabe nela.
13. Variação: **abrir um PDF em uma tela com escala (125%, 150%, 200%), ou levar a janela para outra tela** → o texto é nítido em todas. Em um zoom muito alto de uma página grande, ele fica menos nítido, mas a página nunca fica em branco.
14. Variação: **rolar depressa um PDF longo** → só as páginas perto da vista ficam desenhadas. Uma página que ainda não foi desenhada aparece vazia, no tamanho certo, e se desenha em seguida; a posição não pula.
15. Variação: **desenhar no instante em que o desenho abre** → o traço é salvo, sem precisar de outra mudança. Vale também logo depois de o assistente alterar o desenho aberto e de "Use the one on disk".
   - **Desenhar enquanto o assistente gera um diagrama no desenho aberto** → se a geração falha, o traço é salvo sozinho, sem outra mudança. Antes disso, fechar a aba, fechar a pasta ou sair pergunta, como em qualquer desenho não salvo. Se o assistente grava o diagrama, o desenho mostra o resultado, e o traço feito durante a geração sai.
16. Variação: **abrir um desenho, mover a vista, clicar nele e fechar, sem desenhar** → o arquivo continua no disco exatamente como estava, também quando é de uma versão antiga do Excalidraw.
17. Variação: **abrir um desenho com uma imagem que está num endereço, e não no próprio arquivo, ou com um quadro de HTML gerado** → o desenho abre sem essa parte, e uma faixa diz "Part of this drawing is not shown, because it would load from an address. It stays in the file.". Nada é gravado ao abrir. **Editar o desenho** → a parte que não aparece continua no arquivo, igual.
18. Variação: **desenhar em um desenho que tem grade, tema ou campos de outro programa** → o arquivo recebe as formas, as imagens e a cor de fundo da tela, e todo o resto fica como estava, na mesma ordem e com o mesmo recuo (menos `source` e `version`, que dizem quem gravou por último). Vale também quando o assistente desenha no desenho aberto. O tema do app nunca vai para o arquivo.
   - Se o arquivo mudou por fora, "Keep mine" e "Save a copy…" usam as formas, as imagens e o fundo da tela com o resto do arquivo novo.
   - Conhecido: ligar, desligar ou mudar a grade no editor, ou trocar o tema dele, não chega ao arquivo, nem no primeiro salvamento de um rascunho: a página do desenho só informa a cor de fundo (MRK-309).
19. Variação: **abrir um desenho com um quadro de outro site** → aparecem os do YouTube, Vimeo, Figma, Giphy, StackBlitz, Val Town e Excalidraw. Um post do X ou do Reddit e um Gist aparecem como um cartão vazio, com o ícone de link no canto, que leva ao endereço; um documento do SimplePDF também não abre no quadro. O resto do desenho abre igual, e nada muda no arquivo.
20. Variação: **abrir um desenho com texto, sem internet** → o texto aparece com a fonte dele: as fontes vêm com o app.

21. Variação: **abrir um `.html` recebido de outra pessoa** → a página funciona com os seus scripts, estilos, imagens, arquivos da pasta e dados guardados, mas não dá nenhum comando ao app e não lê, por ele, o conteúdo de um arquivo de fora das pastas abertas. Cada pasta mostrada na prévia tem um endereço só dela, nos três sistemas: a página não lê os arquivos nem os dados guardados de outra pasta. No Linux, o que ela guarda dura enquanto o app está aberto; no Windows, continua lá quando ele abre de novo. (No Windows, um cookie que ela grave de propósito para todas as prévias é visto pelas outras.) Ela também não mostra uma imagem, um estilo nem um script de outra pasta.
   - **Clicar num link da página que abre em outra janela, para um site (`http`, `https`) ou um e-mail (`mailto`)** → um aviso mostra o site inteiro (ou quem recebe o e-mail) e, abaixo, o resto do endereço, com o botão "Open", por 10 segundos. **Clicar em "Open"** → o endereço abre no navegador ou no programa de e-mail. Há um aviso por vez; depois de dois fechados sem "Open", o próximo só aparece um minuto depois. Sem clique nem tecla na janela, não há aviso.
   - **Enviar um formulário `GET` da página para `/`, ou sem destino** → a página continua na tela, com a busca no endereço dela; com `action="other.html"`, abre essa outra página.
   - A janela do app nunca vai para outro endereço.
   - **No Windows, com o foco na página, pressionar `F5`, `Ctrl+R`, `Alt+←` ou `Alt+→`** → o app não é carregado de novo, e o texto não salvo continua. A tecla vai para a página, que pode usá-la. O menu do botão direito sobre a página não tem "Back", "Forward" nem "Refresh"; "Copy" aparece quando há texto selecionado. Com o foco na página, `Ctrl+F` é só dela: a busca do navegador não abre; `Ctrl+P` é do app, como no ponto abaixo, e a impressão do navegador não abre.
   - **Clicar na página e pressionar `Ctrl+P`** → o "Quick Open" abre, como fora dela. Funcionam também, com as teclas que a pessoa escolheu: a paleta de comandos, as buscas, `Ctrl+1` e `Ctrl+2`, trocar de aba, o modo leitura e a ajuda dos atalhos. Criar, apagar, o chat e as configurações não respondem dali, porque uma página pode imitar o aviso da tecla. Salvar, abrir, fechar a aba e `Ctrl+F` respondem no Linux e no macOS, onde são teclas do menu do sistema, que uma página não imita; no Windows, não. Se a própria página usa a tecla, o app não faz nada.
22. Variação: **abrir um documento Markdown ou AsciiDoc com uma imagem da pasta cujo nome tem espaço, acento, parênteses, `%`, `#` ou `&`** → a imagem aparece, também em `<img src="…">` dentro do Markdown. O endereço vale como em um navegador: `%20` é um espaço, `+` é um `+`, e `?` ou `#` sem código terminam o nome (um `#` do nome se escreve `%23`). Um arquivo que tem `%20` no próprio nome se escreve com `%2520`. Uma imagem numa pasta que começa com ponto (`.assets/a.png`, `notes/.img/a.png`) aparece no documento e numa página `.html`, lida pelas mesmas pastas abertas sem abrir o protocolo de arquivos para pastas ocultas; no Linux e no Mac, um nome com `:` ou `\`, ou com o texto `50%5c.png` ou `50%2f.png` no próprio nome, aponta para esse arquivo, nunca para fora da pasta aberta. No Windows, `img\a.png` é o arquivo `a.png` da pasta `img`, como `img/a.png`; antes de um sinal (`img\_a.png`), o Markdown toma a barra para si, e só `/` serve. No Linux e no Mac, o nome com `\` só aparece em AsciiDoc: em Markdown, não.
   - **Com dois painéis, mudar no disco o documento do painel sem foco** → ele se redesenha e continua com as suas imagens: o caminho parte do documento mostrado, não do painel em foco.
   - **O documento, ou uma resposta do assistente, tem o endereço interno do app para um arquivo do computador** → ele não carrega. No documento, aparece como uma imagem que não carregou; na resposta, como texto e link. O app só dá imagens, sons, vídeos e PDFs das pastas abertas, pelo caminho como está escrito: um link do disco dentro da pasta continua a funcionar, a não ser que leve a um lugar da rede que não está aberto: esse é recusado antes de o computador o procurar. Uma pasta aberta da rede funciona como as outras. Fechar a pasta encerra o acesso aos arquivos dela.
23. Variação: **abrir o mesmo desenho nos dois painéis e desenhar em um** → o traço aparece no outro logo depois de ser salvo, e a vista, o zoom e a seleção do outro ficam como estavam. **Desenhar nos dois, em qualquer ordem ou ao mesmo tempo** → os traços dos dois ficam no arquivo e nos dois quadros, sem pergunta.
   - Se os dois mudam a mesma forma ao mesmo tempo, fica a mudança mais nova, pela regra do próprio Excalidraw. Uma forma apagada em um painel não volta pelo outro, nem quando o outro a mudou.
   - `Ctrl+Z` em um painel não tira o que o outro fez. Quando um quadro recebe o que o outro fez, os passos de desfazer dele recomeçam dali.
   - O fundo é o último que foi gravado, nos dois quadros.
   - **Outro programa muda o arquivo, e há um traço não salvo em um dos painéis** → a faixa da variação 10 aparece nos dois, e os dois quadros mostram o desenho da pessoa, com os traços dos dois. "Keep mine" grava esse desenho; "Use the one on disk" mostra o arquivo nos dois. Se o disco recusa a gravação, os dois quadros também mostram os traços que esperam.
   - O que o assistente desenha em um painel aparece no outro.
   - Se o outro quadro está com um traço no meio ou um texto sendo digitado, ele espera e recebe a mudança depois.
   - Um rascunho, ainda sem arquivo, fica em um painel só: veja `navigation/split-panes.md`.
   - **Fechar o desenho em um dos painéis, ou fechar a divisão** → o assistente e `Ctrl+I` continuam a usar o quadro que ficou. Com os dois abertos, usam o do painel ativo.
   - **Abrir o mesmo desenho por dois nomes, um em cada painel (a pasta e um link para ela), e desenhar nos dois** → um traço aparece no outro painel depois de salvo, como acima. Se os dois traços são feitos antes disso, o primeiro fica no arquivo, e a faixa da variação 10 aparece no painel do outro: nada se perde sem a pessoa saber. O mesmo vale se o arquivo é renomeado ou apagado enquanto os dois traços esperam, e se o assistente grava por um nome enquanto a pessoa desenha pelo outro. Uma pasta e outra dentro dela não dão dois nomes: ali os traços se juntam sem pergunta.

## Resultado esperado
Cada tipo abre no seu visualizador; as abas Edit e Preview ficam desativadas onde o formato não suporta edição.
