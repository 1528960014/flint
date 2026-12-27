; Flint NSIS User-Data Protection Guard & Update Diagnostics Logger
;
; Prevents NSIS upgrades or uninstalls (`RMDir /r $INSTDIR`) from wiping user
; data when a user or migration script places Flint data (or points Junctions)
; inside the application installation directory (for example `E:\Flint\data`).
;
; Also appends key installer/uninstaller milestones and busy-file diagnostics to
; `$LOCALAPPDATA\Flint\logs\nsis-update.log` without requiring a special
; NSIS_CONFIG_LOG build, and uses a dedicated guard exit code (101) + flag file
; so handoff never confuses user-data protection with NSIS uninstallFailed (2).
;
; Referenced via `nsis.include: nsis/installer.nsh` in `electron-builder.yml`.
; NOTE: electron-builder invokes makensis with `-WX` (warnings as errors) and
; `-INPUTCHARSET UTF8`, compiling the script twice (installer + uninstaller).
; Keep every Var, Function, and Label strictly scoped to its active pass.

!define FLINT_GUARD_EXIT_CODE 101

!macro FLINT_DEFINE_NSIS_LOGGER PREFIX
  ; Appends one diagnostic line to `$LOCALAPPDATA\Flint\logs\nsis-update.log`.
  ; Stack input: 1) message string (ASCII/UTF-8)
  Function "${PREFIX}flintAppendLog"
    Exch $R0 ; message line
    Push $R1 ; file handle

    CreateDirectory "$LOCALAPPDATA\Flint\logs"
    FileOpen $R1 "$LOCALAPPDATA\Flint\logs\nsis-update.log" a
    ${If} $R1 != ""
      FileSeek $R1 0 END
      FileWrite $R1 "$R0$\r$\n"
      FileClose $R1
    ${EndIf}

    Pop $R1
    Pop $R0
  FunctionEnd
!macroend

!macro FLINT_DEFINE_USERDATA_SCANNER PREFIX
  Var /GLOBAL flintDetectedUserDataPath

  ; Recursively scans a directory up to a bounded depth for Flint user-data
  ; markers while skipping known app-owned directories (`resources` — which also
  ; houses bundled `resources\node\node.exe` and Slipwing assets — `locales`,
  ; `swiftshader`, `node_modules`, `.git`).
  ;
  ; Stack input (top -> bottom):
  ;   1) remaining recursion depth (integer, e.g. 4)
  ;   2) directory path without trailing backslash
  ;
  ; Output:
  ;   $flintDetectedUserDataPath = first matched path, or "" when clean.
  Function "${PREFIX}flintScanDirForUserData"
    Exch $R0 ; remaining depth
    Exch
    Exch $R1 ; directory path
    Push $R2 ; FindFirst handle
    Push $R3 ; FindNext entry name
    Push $R4 ; next depth

    ${If} $flintDetectedUserDataPath != ""
      Goto scan_done
    ${EndIf}
    ${If} $R1 == ""
      Goto scan_done
    ${EndIf}

    ; 1) Direct Flint user-data marker files
    ${If} ${FileExists} "$R1\app.json"
      StrCpy $flintDetectedUserDataPath "$R1\app.json"
      Goto scan_done
    ${EndIf}
    ${If} ${FileExists} "$R1\workspace_data.json"
      StrCpy $flintDetectedUserDataPath "$R1\workspace_data.json"
      Goto scan_done
    ${EndIf}
    ${If} ${FileExists} "$R1\flint_super_agent.db"
      StrCpy $flintDetectedUserDataPath "$R1\flint_super_agent.db"
      Goto scan_done
    ${EndIf}
    ${If} ${FileExists} "$R1\MEMORY.md"
      StrCpy $flintDetectedUserDataPath "$R1\MEMORY.md"
      Goto scan_done
    ${EndIf}

    ; 2) Direct Flint user-data marker directories (`dir\*.*` matches any dir in NSIS)
    ${If} ${FileExists} "$R1\personal_assistant\*.*"
      StrCpy $flintDetectedUserDataPath "$R1\personal_assistant"
      Goto scan_done
    ${EndIf}
    ${If} ${FileExists} "$R1\electron-userdata\*.*"
      StrCpy $flintDetectedUserDataPath "$R1\electron-userdata"
      Goto scan_done
    ${EndIf}
    ${If} ${FileExists} "$R1\kernel_sessions\*.*"
      StrCpy $flintDetectedUserDataPath "$R1\kernel_sessions"
      Goto scan_done
    ${EndIf}

    ; 3) Bounded recursion into subdirectories
    ${If} $R0 <= 0
      Goto scan_done
    ${EndIf}
    IntOp $R4 $R0 - 1

    FindFirst $R2 $R3 "$R1\*.*"
    ${DoWhile} $R3 != ""
      ${If} $R3 != "."
      ${AndIf} $R3 != ".."
      ${AndIf} $R3 != "resources"
      ${AndIf} $R3 != "locales"
      ${AndIf} $R3 != "swiftshader"
      ${AndIf} $R3 != "node_modules"
      ${AndIf} $R3 != ".git"
      ${AndIf} ${FileExists} "$R1\$R3\*.*"
        Push "$R1\$R3"
        Push $R4
        Call "${PREFIX}flintScanDirForUserData"
        ${If} $flintDetectedUserDataPath != ""
          ${ExitDo}
        ${EndIf}
      ${EndIf}
      FindNext $R2 $R3
    ${Loop}
    FindClose $R2

    scan_done:
      Pop $R4
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
  FunctionEnd

  ; Scans a candidate install directory and stops the installer/uninstaller
  ; before `RMDir /r $INSTDIR` can run if Flint user data is detected inside it.
  ;
  ; Stack input (top -> bottom):
  ;   1) mode flag: "abort" (inside Section) or "quit" (inside .onInit / page)
  ;   2) candidate directory path
  Function "${PREFIX}flintGuardInstallDir"
    Exch $R0 ; mode ("abort" | "quit")
    Exch
    Exch $R1 ; candidate directory path
    Push $R2 ; helper temp

    ${If} $R1 == ""
      Goto guard_done
    ${EndIf}

    ; Strip trailing backslash if present (e.g. "E:\Flint\")
    StrCpy $R2 $R1 1 -1
    ${If} $R2 == "\"
      StrCpy $R1 $R1 -1
    ${EndIf}

    ; Never scan a bare drive root (e.g. "E:") or empty path
    StrLen $R2 $R1
    ${If} $R2 <= 2
      Goto guard_done
    ${EndIf}

    ${IfNot} ${FileExists} "$R1\*.*"
      Goto guard_done
    ${EndIf}

    StrCpy $flintDetectedUserDataPath ""
    Push $R1
    Push 4
    Call "${PREFIX}flintScanDirForUserData"

    ${If} $flintDetectedUserDataPath == ""
      Goto guard_done
    ${EndIf}

    Push "guard_abort: installDir=$R1 matched=$flintDetectedUserDataPath"
    Call "${PREFIX}flintAppendLog"

    CreateDirectory "$LOCALAPPDATA\Flint\logs"
    FileOpen $R2 "$LOCALAPPDATA\Flint\logs\nsis-guard-abort.flag" w
    ${If} $R2 != ""
      FileWrite $R2 "installDir=$R1$\r$\nmatched=$flintDetectedUserDataPath$\r$\n"
      FileClose $R2
    ${EndIf}

    MessageBox MB_OK|MB_ICONSTOP|MB_TOPMOST|MB_SETFOREGROUND \
      "检测到 Flint 安装目录内存在用户数据，已中止本次操作以防数据丢失！$\r$\n$\r$\n安装目录：$R1$\r$\n发现数据：$flintDetectedUserDataPath$\r$\n$\r$\n更新或卸载时会清空整个安装目录。请先将用户数据移到安装目录之外的平级目录（例如 E:\FlintData），并更新对应目录联接（Junction）后，再重试。$\r$\n$\r$\n[Flint Data Protection] User data was detected inside the installation directory and this operation was aborted to prevent data loss. Move your data outside the install folder (e.g. E:\FlintData) and retry." \
      /SD IDOK
    SetErrorLevel ${FLINT_GUARD_EXIT_CODE}
    ${If} $R0 == "abort"
      Pop $R2
      Pop $R1
      Pop $R0
      Abort
    ${EndIf}
    Pop $R2
    Pop $R1
    Pop $R0
    Quit

    guard_done:
      Pop $R2
      Pop $R1
      Pop $R0
  FunctionEnd
!macroend

!macro customHeader
  !ifdef BUILD_UNINSTALLER
    !insertmacro FLINT_DEFINE_NSIS_LOGGER "un."
    !insertmacro FLINT_DEFINE_USERDATA_SCANNER "un."
  !else
    !insertmacro FLINT_DEFINE_NSIS_LOGGER ""
    !insertmacro FLINT_DEFINE_USERDATA_SCANNER ""

    ; Runs immediately after MUI_PAGE_DIRECTORY when the user clicks Install so
    ; choosing a directory that contains Flint user data is blocked before
    ; MUI_PAGE_INSTFILES begins.
    Function flintGuardTargetDir
      Push $INSTDIR
      Push "quit"
      Call flintGuardInstallDir

      ; `instFilesPre` appends `\${APP_FILENAME}` when `$INSTDIR` does not
      ; contain `${APP_FILENAME}`; verify that resolved destination as well.
      Push "$INSTDIR\${APP_FILENAME}"
      Push "quit"
      Call flintGuardInstallDir

      ; Returning via Abort inside a custom page creator skips the page silently.
      Abort
    FunctionEnd
  !endif
!macroend

!macro customPageAfterChangeDir
  Page custom flintGuardTargetDir
!macroend

!macro customInit
  Delete "$LOCALAPPDATA\Flint\logs\nsis-guard-abort.flag"
  Push "installer: customInit instdir=$INSTDIR"
  Call flintAppendLog

  !ifndef INSTALL_MODE_PER_ALL_USERS
    Push $perUserInstallationFolder
    Push "quit"
    Call flintGuardInstallDir

    ${If} $perMachineInstallationFolder != $perUserInstallationFolder
      Push $perMachineInstallationFolder
      Push "quit"
      Call flintGuardInstallDir
    ${EndIf}
  !endif

  Push $INSTDIR
  Push "quit"
  Call flintGuardInstallDir
!macroend

!macro customInstall
  Push "installer: customInstall completed instdir=$INSTDIR"
  Call flintAppendLog
!macroend

!macro customUnInit
  Push "uninstaller: customUnInit instdir=$INSTDIR"
  Call un.flintAppendLog

  Push $INSTDIR
  Push "quit"
  Call un.flintGuardInstallDir
!macroend

!macro customUnInstall
  Push "uninstaller: customUnInstall instdir=$INSTDIR"
  Call un.flintAppendLog

  Push $INSTDIR
  Push "abort"
  Call un.flintGuardInstallDir
!macroend

!macro customCheckAppRunning
  ; 安全进程检查钩子：覆盖 app-builder-lib 默认 `StartsWith('$INSTDIR')` 缺尾分隔符导致的
  ; 兄弟目录误杀风险（例如 `C:\Apps\Flint` 误停 `C:\Apps\FlintTools` 下的进程）。
  ; 仅在 PowerShell 可用时通过环境变量传入带尾 `\` 的规范化 `$INSTDIR\`（避免单引号转义问题）。
  Var /GLOBAL flintPsAvailable
  Var /GLOBAL flintCheckRc
  Var /GLOBAL flintCheckRetry
  Var /GLOBAL flintSafeRoot

  nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "if ((Get-Command Get-CimInstance -ErrorAction SilentlyContinue) -and ((Get-ExecutionPolicy -Scope Process) -ne 'Restricted')) { exit 0 } else { exit 1 }"`
  Pop $flintPsAvailable

  StrCpy $flintSafeRoot $INSTDIR
  StrCpy $flintCheckRc $flintSafeRoot 1 -1
  ${If} $flintCheckRc == "\"
    StrCpy $flintSafeRoot $flintSafeRoot -1
  ${EndIf}
  StrCpy $flintSafeRoot "$flintSafeRoot\"
  System::Call 'kernel32::SetEnvironmentVariableW(w "FLINT_GUARD_INSTDIR", w "$flintSafeRoot") i.r0'

  ${if} ${isUpdated}
    Sleep 300
  ${endif}

  ${If} $flintPsAvailable == 0
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$$r=$$env:FLINT_GUARD_INSTDIR; if (-not $$r -or $$r.Length -le 3) { exit 1 }; if ((Get-CimInstance -ClassName Win32_Process | ? {$$_.ProcessId -ne $$PID -and $$_.Path -and $$_.Path.StartsWith($$r, [System.StringComparison]::OrdinalIgnoreCase)}).Count -gt 0) { exit 0 } else { exit 1 }"`
    Pop $flintCheckRc
  ${Else}
    !ifdef INSTALL_MODE_PER_ALL_USERS
      nsExec::Exec `"$CmdPath" /C tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
    !else
      nsExec::Exec `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
    !endif
    Pop $flintCheckRc
  ${EndIf}

  ${If} $flintCheckRc == 0
    ${if} ${isUpdated}
      Sleep 1000
      Goto flint_stop_procs
    ${endif}
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK flint_stop_procs
    Quit

    flint_stop_procs:
    DetailPrint "$(appClosing)"
    ${If} $flintPsAvailable == 0
      nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$$r=$$env:FLINT_GUARD_INSTDIR; if ($$r -and $$r.Length -gt 3) { Get-CimInstance -ClassName Win32_Process | ? {$$_.ProcessId -ne $$PID -and $$_.Path -and $$_.Path.StartsWith($$r, [System.StringComparison]::OrdinalIgnoreCase)} | % { Stop-Process -Id $$_.ProcessId } }"`
      Pop $flintCheckRc
    ${Else}
      !ifdef INSTALL_MODE_PER_ALL_USERS
        nsExec::Exec `taskkill /IM "${APP_EXECUTABLE_FILENAME}"`
      !else
        nsExec::Exec `"$CmdPath" /C taskkill /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
      !endif
      Pop $flintCheckRc
    ${EndIf}
    Sleep 300

    StrCpy $flintCheckRetry 0
    ${Do}
      IntOp $flintCheckRetry $flintCheckRetry + 1
      ${If} $flintPsAvailable == 0
        nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$$r=$$env:FLINT_GUARD_INSTDIR; if (-not $$r -or $$r.Length -le 3) { exit 1 }; if ((Get-CimInstance -ClassName Win32_Process | ? {$$_.ProcessId -ne $$PID -and $$_.Path -and $$_.Path.StartsWith($$r, [System.StringComparison]::OrdinalIgnoreCase)}).Count -gt 0) { exit 0 } else { exit 1 }"`
      ${Else}
        !ifdef INSTALL_MODE_PER_ALL_USERS
          nsExec::Exec `"$CmdPath" /C tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
        !else
          nsExec::Exec `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
        !endif
      ${EndIf}
      Pop $flintCheckRc
      ${If} $flintCheckRc != 0
        ${ExitDo}
      ${EndIf}
      Sleep 1000
      ${If} $flintPsAvailable == 0
        nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -C "$$r=$$env:FLINT_GUARD_INSTDIR; if ($$r -and $$r.Length -gt 3) { Get-CimInstance -ClassName Win32_Process | ? {$$_.ProcessId -ne $$PID -and $$_.Path -and $$_.Path.StartsWith($$r, [System.StringComparison]::OrdinalIgnoreCase)} | % { Stop-Process -Id $$_.ProcessId -Force } }"`
      ${Else}
        !ifdef INSTALL_MODE_PER_ALL_USERS
          nsExec::Exec `taskkill /F /IM "${APP_EXECUTABLE_FILENAME}"`
        !else
          nsExec::Exec `"$CmdPath" /C taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
        !endif
      ${EndIf}
      Pop $flintCheckRc
      Sleep 500
      ${If} $flintCheckRetry > 1
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY flint_retry_continue
        Quit
        flint_retry_continue:
      ${EndIf}
    ${Loop}
  ${EndIf}
!macroend

!macro customRemoveFiles
  ; 普通卸载保持安全最小改动：不接入上游不防 Junction / 不检恢复错误的递归 un.atomicRMDir；
  ; 仅在卸载前探测 `$INSTDIR\resources\node\node.exe` 是否仍被进程占用（严禁误杀系统 node.exe）。
  ${ifNot} ${isUpdated}
    ${If} ${FileExists} "$INSTDIR\resources\node\node.exe"
      ClearErrors
      FileOpen $R0 "$INSTDIR\resources\node\node.exe" a
      ${If} ${Errors}
        Push "uninstaller: bundled_node_locked path=$INSTDIR\resources\node\node.exe"
        Call un.flintAppendLog
        MessageBox MB_OK|MB_ICONSTOP|MB_TOPMOST|MB_SETFOREGROUND \
          "检测到 Flint 内置 Node.js 文件被占用或无法写入，请先关闭相关后台任务或检查目录权限后再重试卸载（不会影响系统安装的 Node.js）。$\r$\n$\r$\n文件：$INSTDIR\resources\node\node.exe$\r$\n$\r$\n[Flint] The bundled Node.js executable inside the install folder is currently locked or inaccessible. Close Flint background tasks (or check folder permissions) and retry uninstall (your system Node.js is untouched)." \
          /SD IDOK
        Abort `Bundled Node.js executable is locked or inaccessible: "$INSTDIR\resources\node\node.exe".`
      ${Else}
        FileClose $R0
      ${EndIf}
    ${EndIf}

    RMDir /r $INSTDIR
    Push "uninstaller: files_removed instdir=$INSTDIR"
    Call un.flintAppendLog
  ${else}
    ; 升级分支保留分阶段移动与回滚，同时显式保存 RMDir 错误态并跳过 `.`/`..` 判断真实残留。
    CreateDirectory "$PLUGINSDIR\old-install"

    Push ""
    Call un.atomicRMDir
    Pop $R0

    ${if} $R0 != 0
      Push "uninstaller: file_busy path=$R0 instdir=$INSTDIR"
      Call un.flintAppendLog
      DetailPrint "File is busy or inaccessible, restoring: $R0"

      Push ""
      Call un.restoreFiles
      Pop $R1
      Push "uninstaller: atomic_restore_completed instdir=$INSTDIR"
      Call un.flintAppendLog
      Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
    ${endif}

    SetOutPath $TEMP
    ClearErrors
    RMDir /r $INSTDIR
    StrCpy $R2 "0"
    ${If} ${Errors}
      StrCpy $R2 "1"
    ${EndIf}

    ; 显式遍历 `$INSTDIR\*.*` 跳过 `.` 和 `..`，避免 `${FileExists} "$INSTDIR\*.*"` 把空根目录误判为残留。
    StrCpy $R3 ""
    FindFirst $R4 $R5 "$INSTDIR\*.*"
    ${DoWhile} $R5 != ""
      ${If} $R5 != "."
      ${AndIf} $R5 != ".."
        StrCpy $R3 $R5
        ${ExitDo}
      ${EndIf}
      FindNext $R4 $R5
    ${Loop}
    FindClose $R4

    ${If} $R3 != ""
      Push "uninstaller: remove_failed_residual_attempting_restore instdir=$INSTDIR entry=$R3 rmdir_err=$R2"
      Call un.flintAppendLog
      DetailPrint "Failed to remove residual files in $INSTDIR; attempting restore"
      Push ""
      Call un.restoreFiles
      Pop $R1
      Abort `Failed to completely remove "$INSTDIR"; restore attempted.`
    ${EndIf}

    Push "uninstaller: files_removed instdir=$INSTDIR rmdir_err=$R2"
    Call un.flintAppendLog
  ${endif}
!macroend
