# StopEatMyMemory

Extensão do Safari para macOS que libera memória de abas em segundo plano. As abas continuam abertas e voltam a carregar quando são selecionadas. O auxiliar nativo roda em segundo plano, sem ícone no Dock.

## Fonte oficial do projeto

A branch [`main`](https://github.com/irinery/StopEatMyMemory/tree/main) é a referência atual para código, documentação e licença. Pull requests têm `main` como destino. Cada release usa uma tag `vMajor.Minor.Patch` em um commit de `main`, com o código e os arquivos de instalação daquela versão nos [Releases do GitHub](https://github.com/irinery/StopEatMyMemory/releases).

## Instalar

O ZIP universal usa assinatura ad hoc e inclui binários pra Macs Apple Silicon e Intel. O mínimo configurado no build é macOS 14 Sonoma. O fluxo de suspensão foi validado no Safari 26.6.2 em Apple Silicon.

1. Baixe o ZIP `StopEatMyMemory-vX.Y.Z-macOS-universal-ad-hoc.zip` no [release mais recente](https://github.com/irinery/StopEatMyMemory/releases/latest). O arquivo `.sha256` acompanha o ZIP.
2. Extraia o ZIP, abra o Terminal na pasta extraída e rode `sh Instalar.sh`. O script copia o app para `~/Applications`, gera uma chave exclusiva para essa instalação e assina o app e a extensão localmente.
3. Abra o StopEatMyMemory pelo Finder em `~/Applications`. O build ad hoc é distribuído sem notarização. O macOS pode exigir aprovação na primeira abertura e Macs gerenciados podem bloquear esse tipo de instalação. [Como o macOS trata apps baixados](https://support.apple.com/pt-br/102445)
4. No Safari, habilite **Ajustes → Avançado → Mostrar recursos para desenvolvedores da web**. Depois marque **Ajustes → Desenvolvimento → Permitir extensões não assinadas**. O Safari redefine essa opção ao encerrar. Marque novamente quando abrir o Safari. [Como rodar extensões no Safari](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension)
5. Em **Safari → Ajustes → Extensões**, ative o StopEatMyMemory nos perfis que vai usar e conceda acesso aos sites que quer gerenciar. [Permissões de extensões](https://developer.apple.com/documentation/safariservices/managing-safari-web-extension-permissions)
6. Na janela do auxiliar, clique em **Configurar PIDs**. Autorize Automação e, quando solicitado, Acessibilidade. A opção **Verificar configuração** informa quantas abas têm PID visível. Clique em **Ativar no login** se quiser que o auxiliar suba em segundo plano ao entrar no macOS. [Menu de debug do WebKit](https://webkit.org/debugging-webkit/#debugging-webprocess)

Pra comparar o checksum, rode o comando abaixo na pasta que contém os dois arquivos, usando o número da versão baixada:

```sh
shasum -a 256 -c StopEatMyMemory-vX.Y.Z-macOS-universal-ad-hoc.zip.sha256
```

Pra atualizar uma instalação ad hoc, encerre o auxiliar, mova o app anterior para outra pasta e rode o instalador do novo ZIP. O instalador recusa sobrescrever um app existente.

## Usar no Safari

Clique no ícone da extensão e abra **Configurações**. A página **Abas e memória** lista as abas do perfil e mostra quanto dos processos WebContent do Safari o auxiliar conseguiu medir.

- **Suspensão automática.** Marque a opção e salve a regra. A extensão verifica a cada minuto. Por padrão, uma aba elegível pode ser suspensa após 15 minutos em segundo plano, mesmo abaixo de 2 GiB. Use 0 pra desativar o critério de inatividade.
- **Regras por domínio.** Configure outro prazo ou deixe um domínio protegido da suspensão automática. Abas selecionadas, com áudio ou com processo compartilhado ficam fora da suspensão automática.
- **Congelar aba.** Use o botão na linha de uma aba elegível. A ação funciona abaixo de 2 GiB e pode usar uma página local de suspensão quando o auxiliar não consegue confirmar o PID. Acima desse teto, o painel compacto também oferece **Congelar maior aba** quando consegue confirmar um alvo.
- **Configurar auxiliar.** Abre a janela do app pelo Safari. Pra mudar o início automático, use **Ajustes do Sistema → Geral → Itens de Início e Extensões**.

## Como funciona e quais são os limites

O auxiliar associa abas a PIDs de WebContent e soma o RSS identificado uma vez por processo. O teto de 2 GiB vale pra essa soma. Acima dele, a extensão tenta suspender abas elegíveis mais antigas mesmo antes do prazo de inatividade. O resultado depende da cobertura de medição e da confirmação de processos exclusivos. Abas restauradas pelo Safari podem aparecer sem processo mensurável. O auxiliar acompanha os eventos do WebKit desde a sua abertura. Pra suspender uma aba, ele precisa ter observado o início do WebContent e confirmado que o processo atende apenas àquela página. Se a captura for interrompida, ele volta a confirmar os processos que o Safari abrir a partir daí.

Com um WebContent exclusivo confirmado, a suspensão encerra esse processo e mantém a aba no Safari. A ação manual por aba e a regra por inatividade também podem substituir a página por uma página leve servida pelo auxiliar em loopback. Esse caminho usa o identificador da aba no Safari, exige acesso da extensão ao site e ao endereço local (`127.0.0.1` ou `localhost`) e salva a URL original antes de navegar. A suspensão por pressão de memória exige a medição e a confirmação do PID. Ao selecionar a aba de novo, a página original é recarregada. Rascunhos e outras informações que o site mantinha só em memória podem se perder. O estado do player depende do site.

A extensão usa Native Messaging para acessar o auxiliar. Os componentes nativos trocam mensagens por loopback com uma chave local. As regras ficam no armazenamento da extensão, e o painel de suspensões representa a sessão atual do Safari. [Native Messaging no Safari](https://developer.apple.com/documentation/safariservices/messaging-between-the-app-and-javascript-in-a-safari-web-extension)

## Compilar e verificar

Instale Xcode e XcodeGen. Rode `sh build.sh` pra gerar um app local ad hoc com sua própria chave. Pra usar um certificado Apple Development já disponível no Chaves, consulte `security find-identity -v -p codesigning` e passe o hash ao compilar. Se o Xcode precisar do time, passe também `SAFARI_DEVELOPMENT_TEAM`.

```sh
sh build.sh
SAFARI_SIGN_IDENTITY='<hash da identidade Apple Development>' sh build.sh
```

Rode os testes a partir da raiz do repositório.

```sh
node --test tests/background.test.js
python3 -B -m unittest discover -s tests
test_dir=$(mktemp -d)
swiftc macos/App/Suspension.swift macos/App/WebKitProcessMonitor.swift tests/SuspensionChecks.swift -o "$test_dir/check"
"$test_dir/check"
```

## Publicar um release

Atualize a versão em `extension/manifest.json` e `macos/project.yml` no mesmo PR. Depois do merge, crie e envie uma tag `vMajor.Minor.Patch` no commit de `main` com essa versão.

O workflow **Release macOS** roda as suítes JavaScript, Python e Swift. Se passarem, ele gera o ZIP universal ad hoc e o SHA-256 e publica os dois no GitHub Releases. A execução manual do workflow pela aba **Actions** gera os arquivos pra conferência local e deixa a publicação para o envio da tag.

Pra empacotar no Mac, rode `sh release/package.sh`. O comando gera o ZIP e o checksum em `.build/`. O instalador gera uma chave exclusiva ao preparar a cópia local.

## Licença

O código-fonte está disponível sob uma licença própria que permite uso não comercial e redistribuição gratuita de cópias inalteradas. A licença exige autorização por escrito para alterações e uso comercial. [Leia a licença completa](LICENSE).
