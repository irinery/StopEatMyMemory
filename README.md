# StopEatMyMemory

Extensão do Safari para macOS que suspende abas em segundo plano pelo PID do WebContent. Quando você volta pra aba, a extensão espera a recarga do Safari e dispara uma recarga na mesma aba se for preciso. O site controla o player.

## Rodar no macOS

Abra `StopEatMyMemory.app` e clique em **Ativar no login** uma vez. O auxiliar passa a iniciar em segundo plano, sem aparecer no Dock. Pra abrir a configuração do app pelo Safari, use **Configurações → Configurar auxiliar**. Pra desativar a abertura automática, use **Ajustes do Sistema → Geral → Itens de Início e Extensões**.

Na janela do app, use **Abrir ajustes do Safari** pra ativar a extensão. No build ad hoc, ela só aparece enquanto **Permitir extensões não assinadas** estiver marcado em **Safari → Ajustes → Desenvolvimento**. O Safari redefine essa opção ao encerrar. Pra uso recorrente, gere um build com assinatura de desenvolvimento. Ative a extensão nos perfis em que quer usá-la e conceda acesso aos sites. [Como rodar extensões no Safari](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension)

O status **Auxiliar em execução** confirma que o app está ouvindo no loopback. A contagem e a suspensão automáticas dependem da extensão ativa no Safari e da opção **Suspensão automática** salva nas configurações da extensão.

Use **Configurar PIDs** e aceite as permissões de Automação e Acessibilidade do macOS quando solicitadas. Se precisar reabrir o Safari pra mostrar os PIDs, o app pede confirmação. **Verificar configuração** mostra quantas abas têm PID visível. O app usa o menu interno do WebKit pra habilitar essa opção. [Menu de debug do WebKit](https://webkit.org/debugging-webkit/#debugging-webprocess)

Clique no ícone do Safari pra ver a memória medida no painel compacto. Abra **Configurações** pra listar as abas, salvar regras por domínio e usar **Congelar aba** na linha de uma página elegível. O botão funciona abaixo de 2 GiB e informa quando o processo não pôde ser confirmado. Com a suspensão automática ligada, a regra padrão suspende abas elegíveis após 15 minutos em segundo plano, mesmo abaixo de 2 GiB. Use 0 pra desativar o critério de tempo.

Acima de 2 GB, **Congelar maior aba** suspende a aba com maior memória medida se o app confirmar o processo. Se ela estiver selecionada, o Safari muda para outra aba da janela, ou abre uma aba vazia quando necessário. A aba congelada fica aberta e recarrega ao ser selecionada novamente.

Com a suspensão automática ativa, o teto global é 2 GB (2.048 MiB) de memória residente nos processos WebContent identificados. Cada PID entra uma única vez na soma. Acima do teto, a extensão tenta suspender as abas elegíveis mais antigas em segundo plano, mesmo antes do prazo de inatividade. O Safari pode ficar acima do teto se o app não conseguir medir ou suspender páginas suficientes. Abas selecionadas, protegidas, com áudio ou sem um processo exclusivo ficam abertas e carregadas. A verificação automática acontece a cada minuto.

A extensão conversa com o app por Native Messaging. O canal entre os dois componentes nativos é restrito ao loopback e autenticado com uma chave gerada no build. [Native Messaging no Safari](https://developer.apple.com/documentation/safariservices/messaging-between-the-app-and-javascript-in-a-safari-web-extension)

## Gerar o app

Pra compilar, use macOS com Xcode e XcodeGen.

```sh
sh build.sh
```

O script imprime o caminho do `.app`, com a extensão, a logo azul e o auxiliar nativo já dentro do pacote. Por padrão, usa assinatura ad hoc. Pra assinar o app e a extensão com um certificado de desenvolvimento disponível no Chaves, consulte `security find-identity -v -p codesigning` e passe o identificador da identidade:

```sh
SAFARI_SIGN_IDENTITY='<hash da identidade Apple Development>' sh build.sh
```

Se precisar informar o time do certificado ao Xcode, passe também `SAFARI_DEVELOPMENT_TEAM`.

## Verificar


```sh
node --test tests/background.test.js
python3 -B -m unittest discover -s tests
test_dir=$(mktemp -d)
swiftc macos/App/Suspension.swift tests/SuspensionChecks.swift -o "$test_dir/check"
"$test_dir/check"
```

No protótipo anterior ao app standalone, com a extensão temporária ativa no Safari 26.6.2, o vídeo do YouTube estava pausado em 29:12. Em segundo plano, a extensão solicitou a suspensão e o auxiliar encerrou o WebContent `19084`. Quando a aba foi selecionada, o Safari registrou uma recarga do documento principal na mesma aba em um novo processo (`19651`). O total de abas da janela continuou em 10.

Depois da recarga, o player começou a tocar perto de 27:29, o timestamp que já estava na URL. Nenhum comando de reprodução, pausa ou busca foi enviado na reativação.
