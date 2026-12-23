# PentaMark 2.14.1 — abertura confiável no Windows

Corrige o aplicativo que não abria, ou que parecia não reagir ao clique.

## O que estava errado

- Ao abrir, a 2.14.0 copiava o cofre inteiro para a base de sincronização e desistia depois de 15 segundos. Cofres grandes ou discos lentos nunca abriam.
- A mesma cópia se repetia a cada 5 segundos e duas vezes a cada salvamento, com uso constante do disco.
- O executável portátil descompactava o aplicativo inteiro a cada abertura, gravando cerca de 700 MB. Um segundo clique durante a espera apagava os arquivos da primeira abertura.
- Em um cofre com centenas de notas, cada tecla recalculava todos os links e convertia a nota inteira, mesmo sem a prévia aberta. A digitação podia travar por segundos.

## O que mudou

- O cofre abre imediatamente. A cópia inicial é feita depois, em segundo plano, e apenas arquivos novos ou alterados são copiados.
- A digitação deixou de travar em notas com links: cada link é procurado uma vez e a prévia só é calculada quando está visível.
- Os traços luminosos do fundo usam metade dos quadros, com a mesma aparência. Em computadores sem placa de vídeo útil, ficam parados em vez de travar o aplicativo.
- O executável portátil prepara o aplicativo uma única vez por versão, em `%LOCALAPPDATA%\PentaMark\app`. As próximas aberturas usam essa cópia. Versões antigas são removidas ao fechar.
- O PentaMark só desiste de abrir quando há um erro real. A mensagem informa o motivo e o registro fica em `%APPDATA%\PentaMark\logs`.
- Se a porta local estiver ocupada ou reservada pelo Windows, outra é usada naquela sessão.
- Se a pasta do cofre não for encontrada, o PentaMark avisa em vez de abrir um cofre vazio.
- Se o aplicativo for encerrado à força, o serviço local também encerra e não impede a próxima abertura.
- A cópia para sincronização para antes de deixar menos de 1 GB livre no disco.

As notas continuam em arquivos Markdown na mesma pasta. A interface não mudou.
