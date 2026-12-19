<#
  Launches the two llama-server instances, one per GPU.
    npm run servers                        # both, Docling vision (default)
    npm run servers -- -Vision qwen        # both, Qwen2.5-Omni vision
    npm run servers -- -Stop               # kill whatever holds 3011/3012
  House style borrowed from /llama/Run.ps1: --load-mode none, q8_0 KV,
  flash-attn on. Difference: one model per card, so --split-mode none
  instead of --tensor-split (which would make the cards fight each other).

  -Vision docling runs Granite Docling V2 2B on :3012. Docling support is
  NOT in upstream llama.cpp releases yet (PR #33607), so it uses a separate
  build in D:\Llama\llama.cpp-pr33607\build\bin. It also needs a different
  prompt on the app side (lib/env.ts VISION_BACKEND=docling selects it).
#>
param(
  [switch]$Stop,
  [switch]$NoWait,
  [ValidateSet('qwen', 'docling')]
  [string]$Vision = 'docling'
)

$ErrorActionPreference = 'Stop'
$Root     = Split-Path -Parent $PSScriptRoot
$LlamaDir = Join-Path $Root 'llama'
$Models   = Join-Path $Root 'Models'
$Logs     = Join-Path $Root 'data\logs'
$Server   = Join-Path $LlamaDir 'llama-server.exe'

foreach ($d in $Logs) { New-Item -ItemType Directory -Force -Path $d | Out-Null }

function Stop-OnPort([int]$Port) {
  $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    try {
      Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue
      Write-Host "  stopped pid $($c.OwningProcess) on :$Port" -ForegroundColor DarkYellow
    } catch { }
  }
}

if ($Stop) {
  Stop-OnPort 3011; Stop-OnPort 3012
  Write-Host '  ports 3011/3012 released' -ForegroundColor Cyan
  return
}

if (-not (Test-Path $Server)) { throw "llama-server.exe not found at $Server" }

$Coordinator = @{
  Port   = 3011
  Gpu    = 0
  Server = $Server
  Model  = Join-Path $Models 'Qwen3.5-4B-IQ4_XS.gguf'
  Ctx   = 16384
  Temp  = '0.2'
  Batch = '256'
}
# Docling needs the PR #33607 build of llama-server (not upstream yet).
# CI artifact from .github/workflows/build-docling.yml lives here.
$DoclingRoot = 'D:\Llama\llama-docling'
$VisionPresets = @{
  qwen = @{
    Server = $Server
    Model  = Join-Path $Models 'Qwen2.5-Omni-7B-Q4_K_M.gguf'
    Mmproj = Join-Path $Models 'Qwen2.5-Omni-7B-mmproj-Q8_0.gguf'
    Ctx    = 12288
    Temp   = '0.1'
    Batch  = '256'
    Extra  = @('--image-min-tokens', '1024')
  }
  docling = @{
    # Dedicated build from the PR branch; the release build can't load this arch.
    Server = Join-Path $DoclingRoot 'llama-server.exe'
    Model  = 'D:\Models\granite-docling-v2-2b-text-q8_0.gguf'
    Mmproj = 'D:\Models\granite-docling-v2-2b-mmproj-f16.gguf'
    Ctx    = 12288
    # Docling is prompt-locked (<doclang> [<ocr>]); temperature is irrelevant.
    Temp   = '0.0'
    Batch  = '512'
    # --special is required: DocLang tags are CONTROL tokens the server
    # suppresses by default, leaving unparseable bare text.
    Extra  = @('--special')
  }
}
$VisionSpec = @{
  Port = 3012
  Gpu  = 1
  Alias = 'vlm'
} + $VisionPresets[$Vision]

function Start-Llama {
  param($Spec, [string]$Alias, [string]$LogPrefix, [string[]]$Extra)

  if (-not (Test-Path $Spec.Server)) { throw "missing server binary: $($Spec.Server)" }
  if (-not (Test-Path $Spec.Model)) { throw "missing model: $($Spec.Model)" }
  if ($Spec.Mmproj -and -not (Test-Path $Spec.Mmproj)) { throw "missing mmproj: $($Spec.Mmproj)" }

  $serverArgs = @(
    '--model', $Spec.Model
    '--alias', $Alias
    '--device', "CUDA$($Spec.Gpu)"
    # --device already pins this process to a single physical card, so the
    # filtered device list has exactly one entry and main-gpu must be 0.
    # (Passing 1 here fails: "invalid value for main_gpu: 1 (available devices: 1)".)
    '--main-gpu', '0'
    '--split-mode', 'none'
    '--n-gpu-layers', '99'
    '--load-mode', 'none'
    '--flash-attn', 'on'
    '--ctx-size', "$($Spec.Ctx)"
    '--cache-type-k', 'q8_0'
    '--cache-type-v', 'q8_0'
    '--batch-size', "$($Spec.Batch)"
    '--ubatch-size', "$($Spec.Batch)"
    '--threads', '4'
    '--jinja'
    '--temp', $Spec.Temp
    '--port', "$($Spec.Port)"
    '--verbosity', '2'
    '--no-webui'
  )
  if ($Spec.Mmproj) {
    $serverArgs += @('--mmproj', $Spec.Mmproj, '--mmproj-offload')
  }
  if ($Spec.Extra) { $serverArgs += $Spec.Extra }
  $serverArgs += $Extra

  Write-Host "  -> $Alias on CUDA$($Spec.Gpu) :$($Spec.Port)" -ForegroundColor Cyan
  Start-Process -FilePath $Spec.Server -ArgumentList $serverArgs -WorkingDirectory (Split-Path -Parent $Spec.Server) `
    -RedirectStandardOutput (Join-Path $Logs "$LogPrefix.out.log") `
    -RedirectStandardError (Join-Path $Logs "$LogPrefix.err.log") `
    -WindowStyle Hidden -PassThru | Out-Null
}

Write-Host "`n  HireMyAss - llama-server`n" -ForegroundColor White
Stop-OnPort 3011; Stop-OnPort 3012

Start-Llama -Spec $Coordinator -Alias 'coordinator' -LogPrefix 'coordinator' -Extra @('--top-k', '20', '--min-p', '0')
Start-Llama -Spec $VisionSpec -Alias 'vlm' -LogPrefix "vision-$Vision"

if ($NoWait) { exit 0 }

foreach ($p in 3011, 3012) {
  $deadline = (Get-Date).AddMinutes(6)
  $ready = $false
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-RestMethod "http://127.0.0.1:$p/health" -TimeoutSec 3
      if ($r.status -eq 'ok') { $ready = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 1000
  }
  if ($ready) { Write-Host "  ok  :$p healthy" -ForegroundColor Green }
  else { Write-Host "  !!  :$p not healthy - check data\logs" -ForegroundColor Red }
}
Write-Host ""
