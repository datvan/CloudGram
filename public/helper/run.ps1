function Start-CloudGramHelper {
    $ErrorActionPreference = "Stop"
    $Origin = "__CLOUDGRAM_ORIGIN__"
    $placeholder = '__CLOUDGRAM_' + 'ORIGIN__'
    $temp = $null
    try {
        $installDir = $env:CLOUDGRAM_INSTALL_DIR
        if (-not $installDir) { $installDir = Join-Path $env:LOCALAPPDATA 'CloudGram\helper' }
        $installDir = [IO.Path]::GetFullPath($installDir)
        $startupDir = $env:CLOUDGRAM_STARTUP_DIR
        if (-not $startupDir) { $startupDir = [Environment]::GetFolderPath('Startup') }
        $helper = Join-Path $installDir 'cloudgram-helper.mjs'
        $removed = $false
        foreach ($legacy in @((Join-Path $startupDir 'CloudGram Helper.lnk'), (Join-Path $installDir 'cloudgram-helper-run.vbs'))) {
            if (Test-Path -LiteralPath $legacy) {
                Remove-Item -LiteralPath $legacy -Force
                $removed = $true
            }
        }
        if ($removed) { Write-Host 'Da go ban tu chay ngam cu.' }

        $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
        if (-not $nodeCommand) {
            Write-Host 'Chua co Node.js. Cai Node.js LTS tu https://nodejs.org roi chay lai lenh nay.' -ForegroundColor Red
            return
        }
        $node = $nodeCommand.Source
        $version = & $node -v
        if ($LASTEXITCODE -ne 0 -or $version -notmatch '^v(\d+)' -or [int]$Matches[1] -lt 20) {
            Write-Host 'Vui long cap nhat Node.js len phien ban 20 tro len roi chay lai.' -ForegroundColor Red
            return
        }
        $sevenZip = Get-Command 7z -ErrorAction SilentlyContinue
        foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
            if ($base -and (Test-Path -LiteralPath (Join-Path $base '7-Zip\7z.exe'))) { $sevenZip = $true }
        }
        if ($sevenZip) { Write-Host 'Da thay 7-Zip.' }
        else { Write-Host 'Chua thay 7-Zip: can cai 7-Zip (https://www.7-zip.org/) de giai nen .rar/.7z.' }
        foreach ($tool in @('ffmpeg', 'ffprobe')) {
            if (Get-Command $tool -ErrorAction SilentlyContinue) { Write-Host "Da thay $tool." }
            else { Write-Host "Chua thay $tool." }
        }
        if ($Origin -eq $placeholder -and -not $env:CLOUDGRAM_SOURCE_FILE) {
            Write-Host 'Ban nay chua duoc cau hinh dia chi trang.' -ForegroundColor Red
            return
        }
        New-Item -ItemType Directory -Path $installDir -Force | Out-Null
        $temp = Join-Path $installDir ([IO.Path]::GetRandomFileName())
        if ($env:CLOUDGRAM_SOURCE_FILE) {
            Copy-Item -LiteralPath $env:CLOUDGRAM_SOURCE_FILE -Destination $temp
        } else {
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            Invoke-WebRequest -UseBasicParsing -Uri "$Origin/helper/cloudgram-helper.mjs" -OutFile $temp
        }
        $contents = [IO.File]::ReadAllText($temp)
        if ((Get-Item -LiteralPath $temp).Length -le 20000 -or
            -not $contents.Contains('/extract/capabilities') -or
            -not $contents.Contains('CLOUDGRAM_HELPER_NO_START') -or
            -not $contents.Contains('CLOUDGRAM_HELPER_IDLE_MS') -or
            (-not $env:CLOUDGRAM_SOURCE_FILE -and $contents.Contains($placeholder))) {
            Write-Host 'Tep helper tai ve khong hop le; chua thay the ban dang cai.' -ForegroundColor Red
            return
        }
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try {
            $build = [BitConverter]::ToString($sha256.ComputeHash([IO.File]::ReadAllBytes($temp))).Replace('-', '').ToLowerInvariant()
        } finally { $sha256.Dispose() }
        Move-Item -LiteralPath $temp -Destination $helper -Force
        $temp = $null
        $port = 47633
        if ($env:CLOUDGRAM_HELPER_PORT) { $port = [int]$env:CLOUDGRAM_HELPER_PORT }
        $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
        foreach ($listener in $listeners) {
            $pidValue = $listener.OwningProcess
            $process = Get-CimInstance Win32_Process -Filter "ProcessId=$pidValue" -ErrorAction SilentlyContinue
            $command = $process.CommandLine
            $allowed = $command -and $command.Contains('cloudgram-helper.mjs')
            if ($env:CLOUDGRAM_INSTALL_DIR) {
                $allowed = $allowed -and $command.IndexOf($helper, [StringComparison]::OrdinalIgnoreCase) -ge 0
            }
            if (-not $allowed) {
                $name = if ($process) { $process.Name } else { 'unknown' }
                Write-Host "Cong $port dang duoc dung boi PID $pidValue ($name); hay dong chuong trinh do roi thu lai." -ForegroundColor Red
                return
            }
            $allowedOrigin = $Origin
            if ($env:CLOUDGRAM_ORIGINS) {
                $origins = @($env:CLOUDGRAM_ORIGINS.Split(',') | Where-Object { $_ })
                if ($origins.Count -gt 0) { $allowedOrigin = $origins[0] }
            }
            $status = $null
            try {
                $status = Invoke-RestMethod -Uri "http://127.0.0.1:$port/status" -Headers @{ Origin = $allowedOrigin; 'X-CloudGram' = '1' } -TimeoutSec 5
            } catch { }
            if ($status -and $status.build -ceq $build) {
                Write-Host 'Helper dang chay san, dung luon.'
                return
            }
            Stop-Process -Id $pidValue -ErrorAction Stop
            Wait-Process -Id $pidValue -ErrorAction SilentlyContinue
        }
        Write-Host 'CloudGram Helper dang chay. Quay lai trang CloudGram. Dong cua so nay hoac nhan Ctrl+C de tat; tu tat sau 10 phut khong dung.'
        & $node $helper
    } catch {
        Write-Host ("Khong the chay CloudGram Helper: " + $_.Exception.Message.Replace("`r", ' ').Replace("`n", ' ')) -ForegroundColor Red
    } finally {
        if ($temp -and (Test-Path -LiteralPath $temp)) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
    }
}
Start-CloudGramHelper
