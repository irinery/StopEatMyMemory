# StopEatMyMemory

Extensão do Safari para macOS que suspende abas em segundo plano pelo PID do WebContent. Quando você volta pra aba, a extensão espera a recarga do Safari e dispara uma recarga na mesma aba se for preciso. O site controla o player.

## Rodar no macOS

Abra `StopEatMyMemory.app`. O auxiliar começa a rodar junto com o app. Você pode fechar a janela enquanto usa a extensão e encerrar o auxiliar com ⌘Q.

Na janela do app, use **Abrir ajustes do Safari** pra ativar a extensão. No build local, o Safari exige **Permitir extensões não assinadas** em **Safari → Ajustes → Desenvolvedor**. Em seguida, conceda acesso aos sites em que quer usar a extensão. [Como rodar extensões no Safari](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension)

Use **Configurar PIDs** e aceite as permissões de Automação e Acessibilidade do macOS quando solicitadas. Se precisar reabrir o Safari pra mostrar os PIDs, o app pede confirmação. **Verificar configuração** mostra quantas abas têm PID visível. O app usa o menu interno do WebKit pra habilitar essa opção. [Menu de debug do WebKit](https://webkit.org/debugging-webkit/#debugging-webprocess)

No popup da extensão, ative a suspensão automática e ajuste os critérios de tempo em segundo plano ou de memória residente (RSS) por aba. O padrão é 15 minutos em segundo plano, com o critério de RSS desativado. As verificações acontecem a cada minuto. O app só encerra o WebContent quando confirma que o processo pertence exclusivamente à aba em segundo plano. Abas emitindo áudio são puladas.

A extensão conversa com o app por Native Messaging. O canal entre os dois componentes nativos é restrito ao loopback e autenticado com uma chave gerada no build. [Native Messaging no Safari](https://developer.apple.com/documentation/safariservices/messaging-between-the-app-and-javascript-in-a-safari-web-extension)

## Gerar o app

Pra compilar, use macOS com Xcode e XcodeGen.

```sh
sh build.sh
```

O script imprime o caminho do `.app`, com a extensão, a logo azul e o auxiliar nativo já dentro do pacote. O app local usa assinatura ad hoc.

## Verificar


```sh
node --test tests/background.test.js
python3 -B -m unittest discover -s tests
```

No protótipo anterior ao app standalone, com a extensão temporária ativa no Safari 26.6.2, o vídeo do YouTube estava pausado em 29:12. Em segundo plano, a extensão solicitou a suspensão e o auxiliar encerrou o WebContent `19084`. Quando a aba foi selecionada, o Safari registrou uma recarga do documento principal na mesma aba em um novo processo (`19651`). O total de abas da janela continuou em 10.

Depois da recarga, o player começou a tocar perto de 27:29, o timestamp que já estava na URL. Nenhum comando de reprodução, pausa ou busca foi enviado na reativação.
