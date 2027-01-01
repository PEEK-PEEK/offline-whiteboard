# 常驻 Windows 中文 OCR 工作进程（PowerShell 5.1 WinRT zh-Hans-CN）
# 通信：stdin 每行一个 JSON {"id":"...","path":"C:/abs/file.png"}；stdout 每行一个 JSON {"id":"...","text":"..."}
# 引擎只初始化一次，单次识别约 80~150ms，避免每次启动 PowerShell 的开销。
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime] | Out-Null
[Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime] | Out-Null

$script:engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language('zh-Hans-CN')))
if (-not $script:engine) { $script:engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }

function Await-WinRT($asyncOp, [Type]$resultType) {
  $m = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 })[0]
  $t = $m.MakeGenericMethod($resultType).Invoke($null, @($asyncOp))
  $t.Wait()
  return $t.Result
}

# 就绪信号
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if (-not $line) { continue }
  $outObj = $null
  $req = $null
  try {
    $req = $line | ConvertFrom-Json
    $stream = $null
    $bmp = $null
    try {
      $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync([string]$req.path)) ([Windows.Storage.StorageFile])
      $stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bmp = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $res = Await-WinRT ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
      $text = ''
      if ($res -and $res.Text) { $text = [string]$res.Text }
    } finally {
      try { if ($stream) { $stream.Dispose() } } catch {}
      try { if ($bmp) { $bmp.Dispose() } } catch {}
    }
    $outObj = @{ id = [string]$req.id; text = $text }
  } catch {
    $outObj = @{ id = $(if ($req) { [string]$req.id } else { '' }); text = ''; error = $_.Exception.Message }
  }
  $json = $outObj | ConvertTo-Json -Compress
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
}
