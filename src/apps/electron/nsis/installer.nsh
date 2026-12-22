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
  ; markers while skipping known app-owned directories (`resources`, `locales`,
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

!macro customRemoveFiles
  ${if} ${isUpdated}
    CreateDirectory "$PLUGINSDIR\old-install"

    Push ""
    Call un.atomicRMDir
    Pop $R0

    ${if} $R0 != 0
      Push "uninstaller: file_busy path=$R0 instdir=$INSTDIR"
      Call un.flintAppendLog
      DetailPrint "File is busy, aborting: $R0"

      ; Attempt to restore previous directory before aborting
      Push ""
      Call un.restoreFiles
      Pop $R0

      Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
    ${endif}
  ${endif}

  ; Move out of $INSTDIR so it can be removed cleanly
  SetOutPath $TEMP
  RMDir /r $INSTDIR
  Push "uninstaller: files_removed instdir=$INSTDIR"
  Call un.flintAppendLog
!macroend
