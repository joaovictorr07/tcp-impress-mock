# TCP Impress Mock

Mock de impressora térmica ESC/POS via TCP para desenvolvimento e debug.

O projeto sobe um servidor TCP na porta `9100`, recebe bytes brutos de impressão (como os enviados por impressoras de rede), interpreta comandos ESC/POS comuns e gera artefatos para inspeção em `mock_printer_output/`.

## O que este mock faz

- Escuta conexões TCP em `0.0.0.0:9100`
- Recebe o payload binário completo de cada conexão
- Salva o binário original (`.bin`)
- Gera resumo textual com:
  - eventos ESC/POS detectados
  - preview de texto imprimível
  - preview em formato de recibo para console
  - dump hexadecimal
- Gera preview limpo em texto (`_clean.txt`)
- Gera preview HTML (`_preview.html`)
- Suporta modo replay para reprocessar um arquivo `.bin`

## Comandos ESC/POS tratados

O parser reconhece principalmente:

- `ESC @` inicialização
- `ESC $` posição absoluta
- `ESC a` alinhamento (left/center/right)
- `ESC E` bold on/off
- `ESC -` underline on/off
- `ESC !` modo de fonte/estilo
- `ESC M` fonte A/B
- `ESC d` avanço de linhas
- `GS !` tamanho (largura/altura)
- `GS B` invertido
- `GS V` corte

Comandos não mapeados são registrados como eventos `unknown_*` no resumo.

## Requisitos

- Node.js 16+

## Como executar

Na raiz do projeto:

```bash
node mock_printer.js
```

Saída esperada no terminal:

- servidor iniciado em `0.0.0.0:9100`
- diretório de saída: `mock_printer_output`

## Estrutura de saída por job

Para cada conexão fechada, um novo job é criado (`0001`, `0002`, ...):

- `mock_printer_output/job_0001.bin`
- `mock_printer_output/job_0001.txt`
- `mock_printer_output/job_0001_clean.txt`
- `mock_printer_output/job_0001_preview.html`

## Replay de arquivo binário

Reprocessa um job salvo sem precisar reenviar pela rede:

```bash
node mock_printer.js --replay mock_printer_output/job_0001.bin
```

Opcionalmente, force um id:

```bash
node mock_printer.js --replay mock_printer_output/job_0001.bin --job-id 0099
```

## Como testar rapidamente

### Opção 1: Netcat (Linux/macOS)

```bash
printf "Pedido 123\nTotal 10.00\n" | nc 127.0.0.1 9100
```

### Opção 2: PowerShell (Windows)

```powershell
$client = New-Object System.Net.Sockets.TcpClient('127.0.0.1', 9100)
$stream = $client.GetStream()
$data = [System.Text.Encoding]::ASCII.GetBytes("Pedido 123`nTotal 10.00`n")
$stream.Write($data, 0, $data.Length)
$stream.Close()
$client.Close()
```

## Observações

- O contador de jobs (`jobCounter`) reinicia quando o processo é reiniciado.
- O parser é focado em debug e observabilidade, não em emulação 100% fiel de firmware.
- O HTML gerado é útil para validar alinhamento e estilo de cupons sem impressora física.

## Arquivo principal

- `mock_printer.js`: servidor TCP, parser ESC/POS e geração dos artefatos.
