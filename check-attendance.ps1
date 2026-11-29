param(
    [int]$CourseId = 9,
    [int]$StudentId = 8,
    [string]$Token = ""
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$baseUrl = "https://moodletvk.duckdns.org/webservice/rest/server.php"

if (-not $Token) {
    foreach ($envFile in @(".env.local", ".env")) {
        if (Test-Path $envFile) {
            $line = Get-Content $envFile | Where-Object { $_ -match "^\s*MOODLE_ATTENDANCE_TOKEN\s*=" } | Select-Object -First 1
            if ($line) {
                $Token = ($line -split "=", 2)[1].Trim().Trim('"').Trim("'")
                break
            }
        }
    }
}

if (-not $Token) {
    Write-Host "Loi: Khong tim thay MOODLE_ATTENDANCE_TOKEN trong .env va chua truyen -Token." -ForegroundColor Red
    exit 1
}

# Bước 1: Lấy attendanceid từ courseid
$rawContentsText = (curl.exe -sS "$($baseUrl)?wstoken=$Token&wsfunction=core_course_get_contents&moodlewsrestformat=json&courseid=$CourseId" 2>&1) -join "`n"
if ([string]::IsNullOrWhiteSpace($rawContentsText)) {
    Write-Host "Loi: Moodle tra ve phan hoi rong o buoc lay noi dung khoa hoc." -ForegroundColor Red
    exit 1
}

try {
    $contents = $rawContentsText | ConvertFrom-Json
} catch {
    Write-Host "Loi: Phan hoi khong phai JSON hop le:`n$rawContentsText" -ForegroundColor Red
    exit 1
}

if ($null -ne $contents -and $contents -isnot [System.Array] -and $contents.PSObject.Properties["exception"]) {
    Write-Host "Loi API Moodle ($($contents.errorcode)): $($contents.message)" -ForegroundColor Red
    exit 1
}

$attModule = $contents.modules | Where-Object { $_.modname -eq "attendance" } | Select-Object -First 1
if (-not $attModule) {
    Write-Host "Khoa hoc ID=$CourseId khong co hoat dong diem danh nao." -ForegroundColor Yellow
    exit 0
}
$attendanceId = $attModule.instance

# Bước 2: Lấy toàn bộ phiên điểm danh và đối chiếu sinh viên
$rawSessionsText = (curl.exe -sS "$($baseUrl)?wstoken=$Token&wsfunction=mod_attendance_get_sessions&moodlewsrestformat=json&attendanceid=$attendanceId" 2>&1) -join "`n"
if ([string]::IsNullOrWhiteSpace($rawSessionsText)) {
    Write-Host "Loi: Moodle/mang tra ve 0 byte (rong) khi goi mod_attendance_get_sessions (attendanceid=$attendanceId)." -ForegroundColor Red
    exit 1
}

if ($rawSessionsText.Trim() -eq "[]") {
    Write-Host "`nKhoa hoc ID=$CourseId (attendanceid=$attendanceId) | Tong so phien: 0 (Moodle tra ve mang rong [])" -ForegroundColor Yellow
    exit 0
}

try {
    $rawSessions = $rawSessionsText | ConvertFrom-Json
} catch {
    Write-Host "Loi: Phan hoi sessions khong phai JSON hop le:`n$rawSessionsText" -ForegroundColor Red
    exit 1
}

if ($null -ne $rawSessions -and $rawSessions -isnot [System.Array] -and $rawSessions.PSObject.Properties["exception"]) {
    Write-Host "Loi API Attendance ($($rawSessions.errorcode)): $($rawSessions.message)" -ForegroundColor Red
    exit 1
}

$sessions = @($rawSessions)
Write-Host "`nKhoa hoc ID=$CourseId (attendanceid=$attendanceId) | Tong so phien: $($sessions.Count) | Sinh vien ID=$StudentId" -ForegroundColor Cyan

$sessions | ForEach-Object {
    $log = $_.attendance_log | Where-Object { $_.studentid -eq $StudentId } | Select-Object -First 1
    $trangThai = if ($log) {
        $st = $_.statuses | Where-Object { $_.id -eq $log.statusid } | Select-Object -First 1
        if ($st) { "$($st.acronym) ($($st.description))" } else { "Da ghi nhan (ID: $($log.statusid))" }
    } else {
        "Chua diem danh"
    }

    [PSCustomObject]@{
        SessionID = $_.id
        ThoiGian  = [DateTimeOffset]::FromUnixTimeSeconds($_.sessdate).ToOffset([TimeSpan]::FromHours(7)).ToString("dd/MM/yyyy HH:mm")
        TrangThai = $trangThai
    }
} | Format-Table -AutoSize