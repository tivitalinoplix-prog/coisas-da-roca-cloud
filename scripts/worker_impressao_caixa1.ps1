<#
.SYNOPSIS
    Worker Invisível de Impressão Térmica Nativo em PowerShell para Caixa 1 (Coisas da Roça)
    100% Nativo (Zero dependência de Node.js).
    Comunicação HTTP via REST API com o Servidor Central (192.168.1.29:3001).
    Dispara na Bematech MP-100S TH / Elgin i8 via Win32 RAW Spooler (winspool.drv).
    Possui a Tríplice Trava de Concorrência do SASIII:
      1. Título de janela do processo DAM/SASIII (Blocklist de termos de venda ativa)
      2. I/O recente no banco local pdv.fdb (< 12 segundos)
      3. Fila do Spooler do Windows (Get-PrintJob)
      4. Cooldown de segurança de 10 segundos pós-fechamento do cupom
#>

[CmdletBinding()]
param(
    [string]$ServerUrl = "https://coisasdaroca-core.onrender.com",
    [string]$ApiKey = "coisasdaroca_internal_caixa1_secret_2026",
    [string]$PrinterName = "MP-100S TH",
    [int]$CooldownSegundos = 10,
    [int]$IntervaloChecagemMs = 3000
)

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# -----------------------------------------------------------------------------
# 0. SISTEMA DE LOG LOCAL (C:\CoisasDaRoca\worker.log)
# -----------------------------------------------------------------------------
$PastaApp = "C:\CoisasDaRoca"
$ArquivoLog = "$PastaApp\worker.log"

if (!(Test-Path $PastaApp)) {
    New-Item -ItemType Directory -Path $PastaApp -Force | Out-Null
}

function Escrever-Log {
    param([string]$Mensagem, [string]$Nivel = "INFO")
    $timestamp = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    $linha = "[$timestamp] [$Nivel] $Mensagem"
    Write-Host $linha
    try {
        Add-Content -Path $ArquivoLog -Value $linha -Encoding UTF8
    } catch {}
}

$script:WorkerMutex = $null
try {
    $createdNew = $false
    # Global\ = trava unica na maquina inteira (servico SYSTEM no boot + sessao do usuario nunca imprimem em dobro)
    $script:WorkerMutex = New-Object System.Threading.Mutex($true, "Global\CoisasDaRocaWorkerCaixa1", [ref]$createdNew)
    if (-not $createdNew) {
        Escrever-Log "Outra instancia do Worker Caixa 1 ja esta ativa nesta maquina. Encerrando copia duplicada." "AVISO"
        exit 0
    }
} catch [System.UnauthorizedAccessException] {
    # Mutex criado pela instancia SYSTEM (boot) -> ja existe worker ativo
    Escrever-Log "Worker ja ativo como servico de inicializacao (SYSTEM). Encerrando copia duplicada." "AVISO"
    exit 0
} catch {}

function Detectar-ImpressoraTermica {
    $printers = Get-Printer -ErrorAction SilentlyContinue
    if (Get-Printer -Name "MP-100S TH" -ErrorAction SilentlyContinue) {
        return "MP-100S TH"
    }
    $termica = $printers | Where-Object { $_.Name -match "(?i)MP-100|MP-4200|Bematech|Elgin|i8|i9|POS|Termica|Cupom|NFCe" } | Select-Object -First 1
    if ($termica) { return $termica.Name }
    # Nunca envia etiqueta ESC/POS para impressoras virtuais (Print to PDF / XPS / OneNote / Fax)
    $defaultReal = $printers | Where-Object {
        $_.Default -eq $true -and $_.Name -notmatch "(?i)PDF|XPS|OneNote|Fax|Microsoft|Send To"
    } | Select-Object -First 1
    if ($defaultReal) { return $defaultReal.Name }
    return $null
}

$PrinterName = Detectar-ImpressoraTermica

Escrever-Log "=========================================================="
Escrever-Log "Iniciando Worker de Impressão Caixa 1 (Coisas da Roça)"
Escrever-Log "Servidor Central: $ServerUrl | Impressora Detectada: '$(if ($PrinterName) { $PrinterName } else { 'NENHUMA_TERMICA_ENCONTRADA' })'"
Escrever-Log "Cooldown: ${CooldownSegundos}s | Polling: ${IntervaloChecagemMs}ms"

# -----------------------------------------------------------------------------
# 1. COMPILAÇÃO DO RAW PRINTER HELPER (Win32 winspool.Drv)
# -----------------------------------------------------------------------------
$rawPrinterHelperCode = @"
using System;
using System.IO;
using System.Runtime.InteropServices;

public class RawPrinterHelper
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
    public class DOCINFOA
    {
        [MarshalAs(UnmanagedType.LPStr)] public string pDocName;
        [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile;
        [MarshalAs(UnmanagedType.LPStr)] public string pDataType;
    }

    [DllImport("winspool.Drv", EntryPoint = "OpenPrinterA", SetLastError = true, CharSet = CharSet.Ansi, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool OpenPrinter([MarshalAs(UnmanagedType.LPStr)] string szPrinter, out IntPtr hPrinter, IntPtr pd);

    [DllImport("winspool.Drv", EntryPoint = "ClosePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool ClosePrinter(IntPtr hPrinter);

    [DllImport("winspool.Drv", EntryPoint = "StartDocPrinterA", SetLastError = true, CharSet = CharSet.Ansi, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool StartDocPrinter(IntPtr hPrinter, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);

    [DllImport("winspool.Drv", EntryPoint = "EndDocPrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool EndDocPrinter(IntPtr hPrinter);

    [DllImport("winspool.Drv", EntryPoint = "StartPagePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool StartPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.Drv", EntryPoint = "EndPagePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool EndPagePrinter(IntPtr hPrinter);

    [DllImport("winspool.Drv", EntryPoint = "WritePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int dwCount, out int dwWritten);

    public static int LastWin32Error = 0;

    public static bool SendBytesToPrinter(string szPrinterName, byte[] bytes, string docName)
    {
        LastWin32Error = 0;
        IntPtr pUnmanagedBytes = IntPtr.Zero;
        IntPtr hPrinter = IntPtr.Zero;
        DOCINFOA di = new DOCINFOA();
        bool bSuccess = false;

        di.pDocName = docName;
        di.pDataType = "RAW";

        if (OpenPrinter(szPrinterName.Normalize(), out hPrinter, IntPtr.Zero))
        {
            if (StartDocPrinter(hPrinter, 1, di))
            {
                if (StartPagePrinter(hPrinter))
                {
                    pUnmanagedBytes = Marshal.AllocCoTaskMem(bytes.Length);
                    Marshal.Copy(bytes, 0, pUnmanagedBytes, bytes.Length);

                    int dwWritten = 0;
                    bSuccess = WritePrinter(hPrinter, pUnmanagedBytes, bytes.Length, out dwWritten);
                    if (!bSuccess) LastWin32Error = Marshal.GetLastWin32Error();
                    EndPagePrinter(hPrinter);
                    Marshal.FreeCoTaskMem(pUnmanagedBytes);
                }
                else
                {
                    LastWin32Error = Marshal.GetLastWin32Error();
                }
                EndDocPrinter(hPrinter);
            }
            else
            {
                LastWin32Error = Marshal.GetLastWin32Error();
            }
            ClosePrinter(hPrinter);
        }
        else
        {
            LastWin32Error = Marshal.GetLastWin32Error();
        }
        return bSuccess;
    }
}
"@

try {
    Add-Type -TypeDefinition $rawPrinterHelperCode -Language CSharp
    Escrever-Log "RawPrinterHelper (winspool.drv) compilado com sucesso."
} catch {
    # Já compilado na sessão
}

# -----------------------------------------------------------------------------
# 2. TRÍPLICE TRAVA DO SASIII (BLOCKLIST + I/O EM PDV.FDB + SPOOLER + COOLDOWN)
# -----------------------------------------------------------------------------
$script:UltimoMomentoVendaAtiva = [DateTime]::MinValue
$script:UltimoTituloRegistrado = ""

function Testar-CaixaOcupado {
    # A) Inspeciona Processo e MainWindowTitle do DAM / SASIII
    $damProcesses = Get-Process -Name "SASIII", "PDV", "DAM*", "SGM*" -ErrorAction SilentlyContinue
    
    if ($damProcesses -and $damProcesses.Count -gt 0) {
        foreach ($proc in $damProcesses) {
            $title = $proc.MainWindowTitle
            if (![string]::IsNullOrWhiteSpace($title)) {
                if ($title -ne $script:UltimoTituloRegistrado) {
                    Escrever-Log "[DEBUG TITULO DAM] Processo: '$($proc.ProcessName)' | Título: '$title'"
                    $script:UltimoTituloRegistrado = $title
                }

                # Se contiver 'Livre' na tela, o operador NÃO está em venda: libera na hora!
                if ($title -match "(?i)livre") {
                    return @{ Ocupado = $false; Motivo = "Caixa Livre confirmado na tela ('$title')" }
                }

                # BLOCKLIST: Bloqueia se contiver termos de venda ativa
                if ($title -match "(?i)venda|cupom|subtotal|pagamento|nfc-e|cpf|fechamento|recebimento|total\s*:") {
                    $script:UltimoMomentoVendaAtiva = [DateTime]::Now
                    return @{ Ocupado = $true; Motivo = "DAM em venda ativa (Título: '$title')" }
                }
            }
        }
    }

    # B) Monitoramento de I/O no Banco de Dados Local (C:\DAM\SASIII\Arqs\pdv.fdb)
    $fdbCaminhos = @(
        "C:\DAM\SASIII\Arqs\pdv.fdb",
        "C:\DAM\SASIII_MEI\Arqs\pdv.fdb",
        "C:\DAM\SASIII MEI\Arqs\pdv.fdb",
        "C:\DAM\pdv.fdb"
    )

    foreach ($fdb in $fdbCaminhos) {
        if (Test-Path $fdb) {
            $ultimaModificacao = (Get-Item $fdb).LastWriteTime
            $segundosDesdeModificacao = ([DateTime]::Now - $ultimaModificacao).TotalSeconds

            if ($segundosDesdeModificacao -ge 0 -and $segundosDesdeModificacao -le 12) {
                $script:UltimoMomentoVendaAtiva = [DateTime]::Now
                $segFormatado = [Math]::Round($segundosDesdeModificacao, 1)
                return @{ Ocupado = $true; Motivo = "Gravação ativa no banco local ($segFormatado seg atrás em $fdb)" }
            }
        }
    }

    # C) Checagem do Spooler de Impressão do Windows (Get-PrintJob)
    try {
        $jobs = Get-PrintJob -PrinterName $PrinterName -ErrorAction SilentlyContinue
        if ($jobs -and $jobs.Count -gt 0) {
            $script:UltimoMomentoVendaAtiva = [DateTime]::Now
            return @{ Ocupado = $true; Motivo = "Spooler com $($jobs.Count) documento(s) em impressão" }
        }
    } catch {
        # Ignora caso impressora não esteja localmente instalada
    }

    # D) Cooldown Pós-Venda (10 segundos de calmaria após fechamento do cupom)
    $segundosDesdeUltimaVenda = ([DateTime]::Now - $script:UltimoMomentoVendaAtiva).TotalSeconds
    if ($segundosDesdeUltimaVenda -lt $CooldownSegundos) {
        $restante = [Math]::Ceiling($CooldownSegundos - $segundosDesdeUltimaVenda)
        return @{ Ocupado = $true; Motivo = "Cooldown de segurança ativo (Aguardando ${restante}s pós-venda)" }
    }

    return @{ Ocupado = $false; Motivo = "Caixa 100% Livre" }
}

# -----------------------------------------------------------------------------
# 3. COMUNICAÇÃO HTTP COM O SERVIDOR CENTRAL NA NUVEM
# -----------------------------------------------------------------------------
$script:UrlCentralAtiva = $ServerUrl

function Obter-HeadersWorker {
    return @{
        'x-api-key' = $ApiKey
        'x-worker-host' = $env:COMPUTERNAME
        'x-worker-printer' = $(if ($PrinterName) { $PrinterName } else { 'NONE' })
        'x-worker-pid' = "$PID"
        'x-worker-version' = '3.5'
    }
}

function Converter-EscPosParaTextoLimpo {
    param([byte[]]$Bytes)
    if (-not $Bytes -or $Bytes.Length -eq 0) { return "" }
    $raw = [System.Text.Encoding]::GetEncoding("ISO-8859-1").GetString($Bytes)
    $limpo = [System.Text.RegularExpressions.Regex]::Replace($raw, "\x1B@|\x1B[!Ea][\s\S]|\x1BB[\s\S]{2}|\x1D[!V][\s\S]", "")
    $limpo = [System.Text.RegularExpressions.Regex]::Replace($limpo, "[^\x09\x0A\x0D\x20-\x7E\xA0-\xFF]", "")
    return $limpo.Trim()
}

$script:PrintEstado = @{
    Linhas = @()
    Idx = 0
    FonteNorm = $null
    FonteBold = $null
}

function Imprimir-ViaDriverWindows {
    param(
        [string]$NomeImpressora,
        [string]$TextoComanda
    )
    if ([string]::IsNullOrWhiteSpace($TextoComanda)) { return $false }
    try {
        Add-Type -AssemblyName System.Drawing -ErrorAction Stop
        $linhas = @($TextoComanda -split "`r?`n")
        $doc = New-Object System.Drawing.Printing.PrintDocument
        $doc.PrinterSettings.PrinterName = $NomeImpressora
        $doc.PrintController = New-Object System.Drawing.StandardPrintController
        $doc.OriginAtMargins = $false
        $doc.DefaultPageSettings.Margins = New-Object System.Drawing.Printing.Margins(0, 0, 0, 0)

        $fonteNormal = New-Object System.Drawing.Font("Consolas", 7.2, [System.Drawing.FontStyle]::Regular)
        $fonteNegrito = New-Object System.Drawing.Font("Consolas", 7.5, [System.Drawing.FontStyle]::Bold)
        $script:PrintEstado.Linhas = $linhas
        $script:PrintEstado.Idx = 0
        $script:PrintEstado.FonteNorm = $fonteNormal
        $script:PrintEstado.FonteBold = $fonteNegrito

        $handler = [System.Drawing.Printing.PrintPageEventHandler]{
            param($sender, $e)
            $st = $script:PrintEstado
            $y = 2.0
            $alturaLinha = 13.0
            $limiteY = [float]$e.PageBounds.Height - 16.0
            while ($st.Idx -lt $st.Linhas.Count) {
                $ln = [string]$st.Linhas[$st.Idx]
                $ehDestaque = ($ln -match '^(COISAS DA ROCA|PEDIDO|CLIENTE|PGTO|\d+\.\s|>>)')
                $f = if ($ehDestaque) { $st.FonteBold } else { $st.FonteNorm }
                $pt = New-Object System.Drawing.PointF(0.0, [float]$y)
                $e.Graphics.DrawString($ln, $f, [System.Drawing.Brushes]::Black, $pt)
                $y += $alturaLinha
                $st.Idx++
                if ($y -ge $limiteY -and $st.Idx -lt $st.Linhas.Count) {
                    $e.HasMorePages = $true
                    return
                }
            }
            $e.HasMorePages = $false
        }
        $doc.add_PrintPage($handler)
        $doc.Print()
        $fonteNormal.Dispose()
        $fonteNegrito.Dispose()
        $doc.Dispose()
        return $true
    } catch {
        Escrever-Log "Fallback Out-Printer acionado: $($_.Exception.Message)" "AVISO"
        try {
            $TextoComanda | Out-Printer -Name $NomeImpressora
            return $true
        } catch {
            Escrever-Log "Falha também no Out-Printer: $($_.Exception.Message)" "ERRO"
            return $false
        }
    }
}

function Obter-ProximoJob {
    try {
        $url = "$script:UrlCentralAtiva/api/impressao/proximo"
        $headers = Obter-HeadersWorker
        $resposta = Invoke-RestMethod -Uri $url -Headers $headers -Method Get -TimeoutSec 5 -ErrorAction Stop
        if ($resposta -and $resposta.job) {
            return $resposta.job
        }
        return $null
    } catch {
        # Loga apenas se for erro diferente de 404/vazio
    }
    return $null
}

function Atualizar-StatusJob {
    param(
        [Parameter(Mandatory=$true)][string]$Id,
        [Parameter(Mandatory=$true)][string]$Status,
        [string]$Erro = $null
    )
    $payload = @{
        id = $Id
        status = $Status
        erro = $Erro
    } | ConvertTo-Json

    try {
        $url = "$script:UrlCentralAtiva/api/impressao/status"
        $headers = Obter-HeadersWorker
        Invoke-RestMethod -Uri $url -Headers $headers -Method Post -Body $payload -ContentType "application/json; charset=utf-8" -TimeoutSec 5 -ErrorAction Stop | Out-Null
        return $true
    } catch {
        Escrever-Log "Falha ao enviar status do job $Id para o servidor central: $($_.Exception.Message)" "AVISO"
        return $false
    }
}

# -----------------------------------------------------------------------------
# 4. LOOP PRINCIPAL DO WORKER
# -----------------------------------------------------------------------------
Escrever-Log "Worker operacional. Conectado ao Servidor Central $ServerUrl"

$script:UltimoLogOcupado = [DateTime]::MinValue
$script:UltimoLogSemImpressora = [DateTime]::MinValue

while ($true) {
    try {
        # 0. Só puxa job se houver uma impressora térmica/física real conectada neste PC
        if ([string]::IsNullOrWhiteSpace($PrinterName)) {
            $PrinterName = Detectar-ImpressoraTermica
            if ([string]::IsNullOrWhiteSpace($PrinterName)) {
                if (([DateTime]::Now - $script:UltimoLogSemImpressora).TotalSeconds -ge 60) {
                    Escrever-Log "⚠️ Nenhuma impressora termica (MP-100S TH / Bematech) detectada neste PC. Aguardando sem puxar fila..." "AVISO"
                    $script:UltimoLogSemImpressora = [DateTime]::Now
                }
                Start-Sleep -Milliseconds 5000
                continue
            }
            Escrever-Log "Impressora termica detectada: '$PrinterName'"
        }

        # 1. Verifica se o Caixa 1 está em operação
        $estado = Testar-CaixaOcupado

        if ($estado.Ocupado) {
            if (([DateTime]::Now - $script:UltimoLogOcupado).TotalSeconds -ge 30) {
                Escrever-Log "⏳ Caixa ocupado ($($estado.Motivo)). Aguardando caixa ficar livre..." "INFO"
                $script:UltimoLogOcupado = [DateTime]::Now
            }
            Start-Sleep -Milliseconds $IntervaloChecagemMs
            continue
        }

        # 2. Caixa 100% Livre! Puxa o próximo job da fila no servidor central
        $job = Obter-ProximoJob

        if ($job) {
            Escrever-Log "📥 Pedido recebido! ID: $($job.id) | Pedido: #$($job.pedido_id) | Cliente: '$($job.cliente_nome)'"

            # Revalida se uma venda não começou neste exato milissegundo
            $recheca = Testar-CaixaOcupado
            if ($recheca.Ocupado) {
                Escrever-Log "⚠️ Venda iniciada no caixa antes da impressão ($($recheca.Motivo))! Revertendo para PENDENTE..." "AVISO"
                Atualizar-StatusJob -Id $job.id -Status "PENDENTE" -Erro "BUSY: $($recheca.Motivo)"
                Start-Sleep -Milliseconds $IntervaloChecagemMs
                continue
            }

            # Verifica se a impressora física não está Offline/Pausada/Sem Papel antes de enviar
            try {
                $prObj = Get-Printer -Name $PrinterName -ErrorAction SilentlyContinue
                if ($prObj -and ($prObj.WorkOffline -or $prObj.PrinterStatus -match '(?i)Offline|Paused|Error|PaperOut')) {
                    $motivoPr = "Impressora '$PrinterName' indisponivel no Windows (Status=$($prObj.PrinterStatus), WorkOffline=$($prObj.WorkOffline))"
                    Escrever-Log "⚠️ $motivoPr" "AVISO"
                    Atualizar-StatusJob -Id $job.id -Status "PENDENTE" -Erro $motivoPr
                    Start-Sleep -Milliseconds $IntervaloChecagemMs
                    continue
                }
            } catch {}

            # Decodifica os bytes ESC/POS
            $base64 = $job.dados_formatados_escpos
            if ([string]::IsNullOrWhiteSpace($base64)) {
                Escrever-Log "❌ Buffer ESC/POS vazio no job $($job.id)" "ERRO"
                Atualizar-StatusJob -Id $job.id -Status "ERRO" -Erro "Buffer ESC/POS nulo"
                continue
            }

            $bytesEscPos = [System.Convert]::FromBase64String($base64)
            $docName = "Comanda WhatsApp - Pedido #$($job.pedido_id)"

            # 3. Disparo RAW direto (comandos GS ! / 48 colunas nativas na Bematech MP-100S TH)
            Escrever-Log "🖨️ Imprimindo comanda #$($job.pedido_id) via RAW na '$PrinterName'..."
            $sucesso = [RawPrinterHelper]::SendBytesToPrinter($PrinterName, $bytesEscPos, $docName)
            $erroDetalhe = $null

            if (-not $sucesso) {
                $winErr = [RawPrinterHelper]::LastWin32Error
                Escrever-Log "⚠️ RAW retornou Win32=$winErr em '$PrinterName'. Tentando fallback Driver Windows..." "AVISO"
                $textoLimpoComanda = Converter-EscPosParaTextoLimpo -Bytes $bytesEscPos
                $sucesso = Imprimir-ViaDriverWindows -NomeImpressora $PrinterName -TextoComanda $textoLimpoComanda
                if (-not $sucesso) {
                    $erroDetalhe = "Falha RAW Win32=$winErr e driver Windows para $PrinterName"
                }
            }

            if ($sucesso) {
                Escrever-Log "✅ Comanda impressa com sucesso na $PrinterName!"
                Atualizar-StatusJob -Id $job.id -Status "IMPRESSO"
            } else {
                Escrever-Log "❌ Falha ao imprimir em '$PrinterName'! Revertendo para PENDENTE..." "ERRO"
                Atualizar-StatusJob -Id $job.id -Status "PENDENTE" -Erro $erroDetalhe
                $PrinterName = Detectar-ImpressoraTermica
            }
        }
    } catch {
        Escrever-Log "Exceção no ciclo principal: $_" "ERRO"
        Start-Sleep -Seconds 3
    }

    Start-Sleep -Milliseconds $IntervaloChecagemMs
}
