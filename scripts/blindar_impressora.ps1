# BLINDAGEM DA IMPRESSORA CONTRA QUEDA DE ENERGIA - COISAS DA ROCA
# - Worker sobe sozinho no BOOT do Windows (mesmo sem ninguem fazer login)
# - Vigia a cada 5 min: se o worker morrer, ele volta sozinho
# - Sem limite de 72h de execucao, reinicio automatico em falha
# - PC nunca entra em suspensao/hibernacao na tomada
$ErrorActionPreference = "Stop"
$dir = "C:\CoisasDaRoca"
$worker = "$dir\worker_impressao_caixa1.ps1"
New-Item -ItemType Directory -Path $dir -Force | Out-Null

Write-Host "[1/5] Copiando worker atualizado..." -ForegroundColor Cyan
$origem = if ($PSScriptRoot) { Join-Path $PSScriptRoot "worker_impressao_caixa1.ps1" } else { "" }
if ($origem -and (Test-Path $origem)) {
    Copy-Item $origem $worker -Force
} else {
    Invoke-WebRequest -UseBasicParsing -Uri "https://raw.githubusercontent.com/tivitalinoplix-prog/coisas-da-roca-cloud/instalador-caixa/scripts/worker_impressao_caixa1.ps1" -OutFile $worker
}

Write-Host "[2/5] Parando workers antigos..." -ForegroundColor Cyan
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" |
    Where-Object { $_.CommandLine -like "*worker_impressao_caixa1*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
schtasks /End /TN "CoisasDaRoca_WorkerImpressao" 2>$null | Out-Null

Write-Host "[3/5] Registrando tarefa de boot + vigia 5 min..." -ForegroundColor Cyan
$acao = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$worker`""
$tBoot = New-ScheduledTaskTrigger -AtStartup
$tBoot.Delay = "PT45S"   # espera rede/spooler subirem
$tLogon = New-ScheduledTaskTrigger -AtLogOn
$tVigia = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
$cfg = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
Register-ScheduledTask -TaskName "CoisasDaRoca_WorkerImpressao" -Action $acao -Trigger @($tBoot, $tLogon, $tVigia) `
    -Settings $cfg -Principal $principal -Force | Out-Null

Write-Host "[4/5] Desligando suspensao/hibernacao na tomada..." -ForegroundColor Cyan
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /hibernate off 2>$null

Write-Host "[5/5] Iniciando worker agora..." -ForegroundColor Cyan
Start-ScheduledTask -TaskName "CoisasDaRoca_WorkerImpressao"
Start-Sleep -Seconds 8
if (Test-Path "$dir\worker.log") { Get-Content "$dir\worker.log" -Tail 6 }

Write-Host ""
Write-Host "PRONTO! Agora, se a energia cair, o worker volta sozinho quando o PC ligar." -ForegroundColor Green
Write-Host "IMPORTANTE (1x so): na BIOS do PC ative 'Restore on AC Power Loss' = 'Power On'" -ForegroundColor Yellow
Write-Host "para o computador religar sozinho quando a energia voltar." -ForegroundColor Yellow
