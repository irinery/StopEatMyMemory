# StopEatMyMemory

Extensão do Safari para macOS que suspende abas em segundo plano pelo PID do WebContent. Quando você volta pra aba, a extensão espera a recarga do Safari e dispara uma recarga na mesma aba se for preciso. O site controla o player.

## Rodar no macOS

Gere o app com Xcode instalado.

```sh
sh build.sh
```

Abra o app no caminho exibido pelo build. No Safari, habilite o menu Desenvolvedor em **Safari → Ajustes → Avançado**, permita extensões sem assinatura nos **Ajustes → Desenvolvedor** e ative o StopEatMyMemory em **Ajustes → Extensões**. Conceda acesso aos sites onde quer usar a extensão. [Como rodar extensões no Safari](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension)

O auxiliar identifica o processo pelo PID que o Safari coloca no título da aba. Habilite o menu interno de debug.

```sh
defaults write com.apple.Safari IncludeInternalDebugMenu -bool true
```

Reabra o Safari e marque **Debug → Miscellaneous Flags → Show Web Process IDs In Page Titles**. Rode `python3 native/bridge.py --check` para conferir se o auxiliar enxerga os PIDs. Autorize o Terminal a controlar o Safari se o macOS pedir. A permissão para extensões sem assinatura pode precisar ser habilitada novamente após reabrir o Safari. [Menu interno do WebKit](https://webkit.org/debugging-webkit/#debugging-webprocess)

Se `defaults write` não tiver acesso às preferências do Safari, encerre o Safari normalmente e abra com `open -a Safari --args -IncludeInternalDebugMenu YES`. O menu Debug fica disponível nessa sessão. Para recuperar as janelas, use **Histórico → Reabrir Todas as Janelas da Última Sessão**.

Inicie o auxiliar e cole o token exibido no popup do StopEatMyMemory. Mantenha o auxiliar rodando enquanto usar a extensão.

```sh
python3 native/bridge.py
```

Ative a suspensão automática no popup. Ela dispara por tempo em segundo plano ou por memória residente (RSS) do processo da aba. O padrão é 15 minutos em segundo plano e limite de RSS desativado. As verificações acontecem a cada minuto.

O auxiliar só envia o sinal ao confirmar que a aba está em segundo plano e que o WebContent pertence exclusivamente a ela. Quando não consegue comprovar isso, pula a aba. Uma aba emitindo áudio também é pulada. O auxiliar escuta exclusivamente no loopback e o token vale pela sessão do auxiliar.

## Verificar

```sh
node --test tests/background.test.js
python3 -B -m unittest discover -s tests
```

No teste com a extensão temporária ativa no Safari 26.6.2, o vídeo do YouTube estava pausado em 29:12. Em segundo plano, a extensão solicitou a suspensão e o auxiliar encerrou o WebContent `19084`. Quando a aba foi selecionada, o Safari registrou uma recarga do documento principal na mesma aba em um novo processo (`19651`). O total de abas da janela continuou em 10.

Depois da recarga, o player começou a tocar perto de 27:29, o timestamp que já estava na URL. Nenhum comando de reprodução, pausa ou busca foi enviado na reativação.
