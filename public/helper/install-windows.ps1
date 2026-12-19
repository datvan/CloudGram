function Install-CloudGramHelper {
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
        $shortcut = Join-Path $startupDir 'CloudGram Helper.lnk'

        function Stop-CloudGramListener {
            $listeners = @(Get-NetTCPConnection -State Listen -LocalPort 47633 -ErrorAction SilentlyContinue)
            foreach ($listener in $listeners) {
                $pidValue = $listener.OwningProcess
                $process = Get-CimInstance Win32_Process -Filter "ProcessId=$pidValue" -ErrorAction SilentlyContinue
                if (-not $process) { continue }
                $command = $process.CommandLine
                $allowed = $command -and $command.Contains('cloudgram-helper.mjs')
                if ($env:CLOUDGRAM_INSTALL_DIR) {
                    $allowed = $allowed -and $command.IndexOf($helper, [StringComparison]::OrdinalIgnoreCase) -ge 0
                }
                if ($allowed) {
                    Stop-Process -Id $pidValue -ErrorAction Stop
                    Wait-Process -Id $pidValue -ErrorAction SilentlyContinue
                } else {
                    Write-Host "Cong 47633 dang duoc dung boi PID $pidValue ($($process.Name)); hay dong chuong trinh do roi thu lai." -ForegroundColor Red
                    return $false
                }
            }
            return $true
        }

        if ($env:CLOUDGRAM_UNINSTALL -eq '1') {
            if (-not (Stop-CloudGramListener)) { return }
            if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut -Force }
            if (Test-Path -LiteralPath $installDir) { Remove-Item -LiteralPath $installDir -Recurse -Force }
            Write-Host 'Da go CloudGram Helper.'
            return
        }
        if ($Origin -eq $placeholder -and -not $env:CLOUDGRAM_SOURCE_FILE) {
            Write-Host 'Ban nay chua duoc cau hinh dia chi trang.' -ForegroundColor Red
            return
        }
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
        New-Item -ItemType Directory -Path $installDir -Force | Out-Null
        New-Item -ItemType Directory -Path $startupDir -Force | Out-Null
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
            (-not $env:CLOUDGRAM_SOURCE_FILE -and $contents.Contains($placeholder))) {
            Write-Host 'Tep helper tai ve khong hop le; chua thay the ban dang cai.' -ForegroundColor Red
            return
        }
        if (-not (Stop-CloudGramListener)) { return }
        Move-Item -LiteralPath $temp -Destination $helper -Force
        $temp = $null
        $vbs = Join-Path $installDir 'cloudgram-helper-run.vbs'
        $commandLine = '"' + $node + '" "' + $helper + '"'
        $vbsLine = 'CreateObject("WScript.Shell").Run "' + $commandLine.Replace('"', '""') + '", 0, False'
        [IO.File]::WriteAllText($vbs, $vbsLine + "`r`n", [Text.Encoding]::ASCII)
        $arguments = '//B //Nologo "' + $vbs + '"'
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut($shortcut)
        $link.TargetPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
        $link.Arguments = $arguments
        $link.WorkingDirectory = $installDir
        $link.WindowStyle = 7
        $link.Description = 'CloudGram Helper'
        $link.Save()
        if ($env:CLOUDGRAM_NO_START -ne '1') {
            Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\wscript.exe') -ArgumentList $arguments
            $running = $false
            $deadline = [DateTime]::UtcNow.AddSeconds(8)
            while ([DateTime]::UtcNow -lt $deadline) {
                $client = New-Object System.Net.Sockets.TcpClient
                try {
                    $client.Connect('127.0.0.1', 47633)
                    $running = $true
                    break
                } catch { Start-Sleep -Milliseconds 200 } finally { $client.Dispose() }
            }
            if ($running) {
                Write-Host 'Da cai va dang chay. Tu gio CloudGram Helper tu chay ngam moi khi ban dang nhap Windows.'
            } else {
                Write-Host 'Da cai nhung chua thay helper chay; thu dang xuat roi dang nhap lai.'
            }
        }
        $sevenZip = Get-Command 7z -ErrorAction SilentlyContinue
        foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
            if ($base -and (Test-Path -LiteralPath (Join-Path $base '7-Zip\7z.exe'))) { $sevenZip = $true }
        }
        if ($sevenZip) { Write-Host 'Da thay 7-Zip.' }
        else { Write-Host 'Chua thay 7-Zip: can cai 7-Zip (https://www.7-zip.org/) de giai nen .rar/.7z.' }
    } catch {
        Write-Host ("Khong the cai hoac go CloudGram Helper: " + $_.Exception.Message.Replace("`r", ' ').Replace("`n", ' ')) -ForegroundColor Red
    } finally {
        if ($temp -and (Test-Path -LiteralPath $temp)) { Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue }
    }
}
Install-CloudGramHelper
