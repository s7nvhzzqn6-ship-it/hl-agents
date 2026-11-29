param(
  [string]$ConnectorId = "windows-notify",
  [string]$HostUrl = "http://127.0.0.1:8787",
  [Parameter(Mandatory=$true)][string]$Token,
  [string]$Machine = $env:COMPUTERNAME
)

$ErrorActionPreference = "Stop"
$headers = @{ "X-HL-Connector-Token" = $Token; "Content-Type" = "application/json" }
$bridgeBase = $HostUrl.TrimEnd("/") + "/api/connectors/" + $ConnectorId + "/bridge"
$sessionId = $null

function Invoke-Toast {
  param([string]$Title, [string]$Message)
  try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    $template = [Windows.UI.Notifications.ToastTemplateType]::ToastText02
    $xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent($template)
    $nodes = $xml.GetElementsByTagName("text")
    $nodes.Item(0).AppendChild($xml.CreateTextNode($Title)) | Out-Null
    $nodes.Item(1).AppendChild($xml.CreateTextNode($Message)) | Out-Null
    $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
    $aumid = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe"
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($aumid).Show($toast)
    return
  } catch {
    # WinRT 不可用时回退到托盘气泡
  }
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $notify = New-Object System.Windows.Forms.NotifyIcon
    $notify.Icon = [System.Drawing.SystemIcons]::Information
    $notify.BalloonTipTitle = $Title
    $notify.BalloonTipText = $Message
    $notify.Visible = $true
    $notify.ShowBalloonTip(5000)
    Start-Sleep -Seconds 6
    $notify.Dispose()
  } catch {
    Write-Host ("通知失败: " + $_.Exception.Message)
  }
}

function Hello-Bridge {
  $body = @{ machine = $Machine } | ConvertTo-Json
  $response = Invoke-RestMethod -Method Post -Uri ($bridgeBase + "/hello") -Headers $headers -Body $body -TimeoutSec 15
  $script:sessionId = $response.sessionId
  Write-Host ("已连接 host: " + $HostUrl)
}

$delay = 1
while ($true) {
  try {
    if (-not $sessionId) { Hello-Bridge }
    $body = @{ sessionId = $sessionId; timeoutMs = 25000 } | ConvertTo-Json
    $result = Invoke-RestMethod -Method Post -Uri ($bridgeBase + "/poll") -Headers $headers -Body $body -TimeoutSec 35
    $delay = 1
    foreach ($msg in $result.messages) {
      Write-Host ("收到通知: " + $msg.title)
      Invoke-Toast -Title $msg.title -Message $msg.message
    }
  } catch {
    Write-Host ("连接中断，重连中: " + $_.Exception.Message)
    $sessionId = $null
    Start-Sleep -Seconds $delay
    if ($delay -lt 15) { $delay = $delay * 2 }
  }
}
