!include "LogicLib.nsh"
!include "$%FORGE_NSIS_OWNERSHIP_INCLUDE%"

Var ForgeValidationError
Var ForgeCanonicalPath
Var ForgePathPrefix
Var ForgePathOffset
Var ForgePathChar
Var ForgePathAttributes
!ifndef BUILD_UNINSTALLER
Var ForgeFailureStage
Var ForgeFailurePath
Var ForgeFailureCode
Var ForgeTargetHasEntries
Var ForgeScanDirectory
Var ForgeScanHandle
Var ForgeScanName
Var ForgeScanEntry
Var ForgeScanAttributes
Var ForgeScanOwned
Var ForgeHasRegisteredInstall
!endif

; NSIS FindFirst/FindNext expose an error flag but not the Win32 error code.
; Reprobe only failed calls through System's ?e option, which captures
; GetLastError before the plug-in can disturb it. WIN32_FIND_DATAW is 592 bytes.
!macro ForgeProbeFindFirstError DIRECTORY OUT_ERROR
  Push $R8
  Push $R9
  System::Alloc 592
  Pop $R8
  ${If} $R8 == 0
    StrCpy ${OUT_ERROR} -1
  ${Else}
    System::Call 'Kernel32::FindFirstFileW(w "${DIRECTORY}\\*", p $R8) p .R9 ?e'
    Pop ${OUT_ERROR}
    ${If} $R9 != -1
      System::Call 'Kernel32::FindClose(p $R9)'
      StrCpy ${OUT_ERROR} 0
    ${EndIf}
    System::Free $R8
  ${EndIf}
  Pop $R9
  Pop $R8
!macroend

!macro ForgeProbeFindNextError HANDLE OUT_ERROR
  Push $R8
  Push $R9
  System::Alloc 592
  Pop $R8
  ${If} $R8 == 0
    StrCpy ${OUT_ERROR} -1
  ${Else}
    System::Call 'Kernel32::FindNextFileW(p ${HANDLE}, p $R8) i .R9 ?e'
    Pop ${OUT_ERROR}
    ${If} $R9 != 0
      StrCpy ${OUT_ERROR} 0
    ${EndIf}
    System::Free $R8
  ${EndIf}
  Pop $R9
  Pop $R8
!macroend

!macro ForgeValidateRegisteredUninstaller ROOT
  ReadRegStr $3 ${ROOT} "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $3 != ""
    Push "$3"
!ifdef BUILD_UNINSTALLER
    Call un.ForgeGetInQuotes
!else
    Call GetInQuotes
!endif
    Pop $3
    GetFullPathName $3 "$3"
    GetFullPathName $4 "$INSTDIR\${UNINSTALL_FILENAME}"
    System::Call 'kernel32::lstrcmpiW(w "$3", w "$4") i .r5'
    ${If} $5 != 0
      StrCpy $ForgeValidationError "A Forge AI uninstall registration points to an unexpected executable. It will not be launched or changed by this installer."
    ${EndIf}
  ${EndIf}
!macroend

!macro ForgeValidateUninstallerRegistration ROOT
  ReadRegStr $3 ${ROOT} "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${If} $3 == ""
    StrCpy $ForgeValidationError "The registered Forge AI installation has no uninstaller registration. No files were removed."
  ${Else}
    Push "$3"
    Call un.ForgeGetInQuotes
    Pop $3
    GetFullPathName $3 "$3"
    GetFullPathName $4 "$INSTDIR\${UNINSTALL_FILENAME}"
    System::Call 'kernel32::lstrcmpiW(w "$3", w "$4") i .r5'
    ${If} $5 != 0
      StrCpy $ForgeValidationError "The registered Forge AI uninstaller points to an unexpected executable. No files were removed."
    ${EndIf}
  ${EndIf}
!macroend

!macro ForgeDefineHardLinkChecker PREFIX
Function ${PREFIX}ForgeCheckHardLinkCount
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4

  System::Call 'Kernel32::GetFileAttributesW(w "$ForgePathPrefix") i .R0 ?e'
  Pop $R1
  ${If} $R0 == -1
    ${If} $R1 == 2
    ${OrIf} $R1 == 3
      Goto forge_hardlink_return
    ${Else}
      StrCpy $ForgeValidationError "Could not inspect a Forge-owned file. No files were changed."
      Goto forge_hardlink_return
    ${EndIf}
  ${EndIf}
  IntOp $R1 $R0 & 0x400
  ${If} $R1 != 0
    StrCpy $ForgeValidationError "A Forge-owned file became a reparse point. No files were changed."
    Goto forge_hardlink_return
  ${EndIf}
  IntOp $R1 $R0 & 0x10
  ${If} $R1 != 0
    Goto forge_hardlink_return
  ${EndIf}

  System::Call 'Kernel32::CreateFileW(w "$ForgePathPrefix", i 0x80, i 7, p 0, i 3, i 0x00200000, p 0) p .R0'
  ${If} $R0 == -1
    StrCpy $ForgeValidationError "Could not validate links to a Forge-owned file. No files were changed."
    Goto forge_hardlink_return
  ${EndIf}
  System::Alloc 52
  Pop $R1
  ${If} $R1 == 0
    System::Call 'Kernel32::CloseHandle(p R0) i .R2'
    StrCpy $ForgeValidationError "Could not allocate memory to validate a Forge-owned file. No files were changed."
    Goto forge_hardlink_return
  ${EndIf}
  System::Call 'Kernel32::GetFileInformationByHandle(p R0, p R1) i .R2'
  ${If} $R2 == 0
    System::Free $R1
    System::Call 'Kernel32::CloseHandle(p R0) i .R3'
    StrCpy $ForgeValidationError "Could not validate links to a Forge-owned file. No files were changed."
    Goto forge_hardlink_return
  ${EndIf}
  System::Call '*$R1(i .R2, i, i, i, i, i, i, i, i, i, i .R3)'
  System::Free $R1
  System::Call 'Kernel32::CloseHandle(p R0) i .R4'
  IntOp $R0 $R2 & 0x400
  ${If} $R0 != 0
    StrCpy $ForgeValidationError "A Forge-owned file became a reparse point. No files were changed."
  ${ElseIf} $R3 != 1
    StrCpy $ForgeValidationError "A Forge-owned file has a hard link outside its installation. No files were changed."
  ${EndIf}

  forge_hardlink_return:
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd
!macroend

!macro ForgeInstallerFailure
  ${If} ${Silent}
    SetErrorLevel 2
    Quit
  ${Else}
    MessageBox MB_ICONSTOP "$ForgeValidationError"
    Abort
  ${EndIf}
!macroend

; Post-registration ACL failures leave the install identity in place so a
; support engineer can identify the exact operation without capturing raw
; command output or writing outside Forge's own registry key.
!macro ForgeAclFailure
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "ForgeLastInstallFailure" "$ForgeFailureStage | $ForgeFailurePath | $ForgeFailureCode | $ForgeValidationError"
  !insertmacro ForgeInstallerFailure
!macroend

!macro preInit
  ; electron-builder calls this before multi-user and /D resolution. The
  ; effective target is validated in customInit after those values are final.
!macroend

!macro customInit
  Call ForgeNormalizeInstallPath
  Call ForgeValidateInstallTarget
  ${If} $ForgeValidationError != ""
    !insertmacro ForgeInstallerFailure
  ${EndIf}
  DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "ForgeLastInstallFailure"
  ClearErrors
!macroend

; Recheck the directory selected in the assisted UI. Abort skips this
; invisible validation page only after a safe destination has been confirmed.
!macro customPageAfterChangeDir
  Page custom ForgeValidateSelectedPath
!macroend

!macro ForgeDefineInstallerFunctions
Function ForgeNormalizeInstallPath
  ; Mirror electron-builder's app-subdirectory rule without relying on its
  ; later StrContains include, so validation and installation use one path.
  StrLen $0 "$INSTDIR"
  StrLen $1 "${APP_FILENAME}"
  StrCpy $2 "0"
  StrCpy $3 "0"
  forge_find_appname:
  IntCmp $3 $0 forge_no_appname forge_test_appname forge_no_appname
  forge_test_appname:
  StrCpy $4 "$INSTDIR" $1 $3
  StrCmp $4 "${APP_FILENAME}" forge_appname_found
  IntOp $3 $3 + 1
  Goto forge_find_appname
  forge_appname_found:
  StrCpy $2 "1"
  forge_no_appname:
  ${If} $2 == "0"
    StrCpy $INSTDIR "$INSTDIR\${APP_FILENAME}"
  ${EndIf}
  GetFullPathName $ForgeCanonicalPath "$INSTDIR"
  StrCpy $INSTDIR "$ForgeCanonicalPath"
FunctionEnd

Function ForgeValidateSelectedPath
  Call ForgeNormalizeInstallPath
  Call ForgeValidateInstallTarget
  ${If} $ForgeValidationError != ""
    MessageBox MB_ICONSTOP "$ForgeValidationError"
    SetErrorLevel 2
    Quit
  ${EndIf}
  Abort
FunctionEnd

Function ForgeValidateInstallTarget
  StrCpy $ForgeValidationError ""
  Call ForgeCheckPathComponents
  ${If} $ForgeValidationError != ""
    Return
  ${EndIf}

  ; Never let the standard electron-builder upgrade lookup silently invoke an
  ; old uninstaller in some other directory. Existing installs must be
  ; upgraded in place and their complete tree must match this packaged file set.
  Call ForgeCheckRegisteredLocation
  ${If} $ForgeValidationError != ""
    Return
  ${EndIf}

  StrCpy $ForgeTargetHasEntries "0"
  ClearErrors
  FindFirst $ForgeScanHandle $ForgeScanName "$INSTDIR\*"
  ${IfNot} ${Errors}
    ${Do}
      ${If} $ForgeScanName != "."
      ${AndIf} $ForgeScanName != ".."
        StrCpy $ForgeTargetHasEntries "1"
        ${ExitDo}
      ${EndIf}
      ClearErrors
      FindNext $ForgeScanHandle $ForgeScanName
      ${If} ${Errors}
        !insertmacro ForgeProbeFindNextError $ForgeScanHandle $0
        ${If} $0 != 18
          StrCpy $ForgeValidationError "Could not safely inspect the destination folder. No files were changed."
        ${EndIf}
        StrCpy $ForgeScanName ""
      ${EndIf}
    ${LoopWhile} $ForgeScanName != ""
    FindClose $ForgeScanHandle
  ${Else}
    ; FindFirst reports ERROR_FILE_NOT_FOUND for an empty directory as well
    ; as a missing one. Distinguish that safe case from access and I/O errors.
    !insertmacro ForgeProbeFindFirstError "$INSTDIR" $0
    ${If} $0 == 2
    ${OrIf} $0 == 3
      StrCpy $3 $0
      System::Call 'Kernel32::GetFileAttributesW(w "$INSTDIR") i .r1 ?e'
      Pop $2
      ${If} $1 == -1
        ${If} $2 != 2
        ${AndIf} $2 != 3
          StrCpy $ForgeValidationError "Could not safely inspect the destination folder. No files were changed."
        ${EndIf}
      ${Else}
        ${If} $3 != 2
          StrCpy $ForgeValidationError "Could not safely inspect the destination folder. No files were changed."
        ${Else}
          IntOp $1 $1 & 0x10
          ${If} $1 == 0
            StrCpy $ForgeValidationError "The destination path is not a folder. Choose a normal local folder."
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${Else}
      StrCpy $ForgeValidationError "Could not safely inspect the destination folder. No files were changed."
    ${EndIf}
  ${EndIf}

  ${If} $ForgeValidationError != ""
    Return
  ${EndIf}

  ${If} $ForgeTargetHasEntries == "1"
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $0 == ""
      ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${EndIf}
    GetFullPathName $0 "$0"
    System::Call 'kernel32::lstrcmpiW(w "$0", w "$INSTDIR") i .r1'
    ${If} $1 != 0
      StrCpy $ForgeValidationError "The destination is not an empty folder or a registered Forge AI install. Choose an empty folder."
      Return
    ${EndIf}
    Call ForgeScanInstalledTree
    ${If} $ForgeValidationError != ""
      Return
    ${EndIf}
  ${ElseIf} $ForgeHasRegisteredInstall == "1"
    StrCpy $ForgeValidationError "The registered Forge AI install folder is missing or empty. Resolve it before upgrading."
    Return
  ${EndIf}
FunctionEnd

Function ForgeCheckRegisteredLocation
  StrCpy $ForgeValidationError ""
  StrCpy $ForgeHasRegisteredInstall "0"
  !insertmacro ForgeValidateRegisteredUninstaller HKCU
  ${If} $ForgeValidationError != ""
    Return
  ${EndIf}
  !insertmacro ForgeValidateRegisteredUninstaller HKLM
  ${If} $ForgeValidationError != ""
    Return
  ${EndIf}
  ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ReadRegStr $2 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation

  ${If} $0 != ""
    StrCpy $ForgeHasRegisteredInstall "1"
    GetFullPathName $0 "$0"
    System::Call 'kernel32::lstrcmpiW(w "$0", w "$INSTDIR") i .r1'
    ${If} $1 != 0
      StrCpy $ForgeValidationError "A Forge AI install is registered at a different location. This installer will not invoke its uninstaller or change its shortcuts. Upgrade that install in place."
      Return
    ${EndIf}
  ${EndIf}
  ${If} $2 != ""
    StrCpy $ForgeHasRegisteredInstall "1"
    GetFullPathName $2 "$2"
    System::Call 'kernel32::lstrcmpiW(w "$2", w "$INSTDIR") i .r1'
    ${If} $1 != 0
      StrCpy $ForgeValidationError "A machine-wide Forge AI install is registered at a different location. This installer will not alter it."
      Return
    ${EndIf}
  ${EndIf}

  ; Also catch a stale uninstall key without its companion install location.
  ReadRegStr $0 HKCU "${UNINSTALL_REGISTRY_KEY}" DisplayName
  ReadRegStr $2 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 != ""
  ${AndIf} $2 == ""
    StrCpy $ForgeValidationError "A Forge AI uninstall registration has no install location. Resolve that registration before installing another copy."
    Return
  ${EndIf}
  ReadRegStr $0 HKLM "${UNINSTALL_REGISTRY_KEY}" DisplayName
  ReadRegStr $2 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $2 != ""
    StrCpy $ForgeHasRegisteredInstall "1"
  ${EndIf}
  ${If} $0 != ""
  ${AndIf} $2 == ""
    StrCpy $ForgeValidationError "A machine-wide Forge AI uninstall registration has no install location. Resolve it before installing another copy."
    Return
  ${EndIf}
FunctionEnd
!macroend

!macro ForgeDefinePathComponentChecker PREFIX
Function ${PREFIX}ForgeCheckPathComponents
  StrCpy $ForgeValidationError ""
  GetFullPathName $ForgeCanonicalPath "$INSTDIR"
  StrCpy $0 $ForgeCanonicalPath 2
  ${If} $0 == "\\"
    StrCpy $ForgeValidationError "Network install paths are not supported. Choose a local drive folder."
    Return
  ${EndIf}
  StrCpy $0 $ForgeCanonicalPath 1 1
  StrCpy $1 $ForgeCanonicalPath 1 2
  ${If} $0 == ""
  ${OrIf} $1 != "\"
    StrCpy $ForgeValidationError "Choose a fully qualified local drive folder for Forge AI."
    Return
  ${EndIf}

  StrCpy $ForgePathPrefix $ForgeCanonicalPath 3
  StrCpy $ForgePathOffset 3
  Call ${PREFIX}ForgeCheckPathComponent
  ${If} $ForgeValidationError != ""
    Return
  ${EndIf}
  forge_path_loop:
  StrCpy $ForgePathChar $ForgeCanonicalPath 1 $ForgePathOffset
  ${If} $ForgePathChar == ""
    StrCpy $ForgePathPrefix $ForgeCanonicalPath
    Call ${PREFIX}ForgeCheckPathComponent
    Return
  ${EndIf}
  ${If} $ForgePathChar == "\"
    Call ${PREFIX}ForgeCheckPathComponent
    ${If} $ForgeValidationError != ""
      Return
    ${EndIf}
    StrCpy $ForgePathPrefix "$ForgePathPrefix\"
  ${Else}
    StrCpy $ForgePathPrefix "$ForgePathPrefix$ForgePathChar"
  ${EndIf}
  IntOp $ForgePathOffset $ForgePathOffset + 1
  Goto forge_path_loop
FunctionEnd

Function ${PREFIX}ForgeCheckPathComponent
  ; Drive letters can map to remote filesystems even when the path is not UNC.
  ; Restrict install roots to known local fixed volumes so hard-link metadata is
  ; not treated as complete when a filesystem can return partial information.
  StrLen $0 "$ForgePathPrefix"
  ${If} $0 == 3
    System::Call 'kernel32::GetDriveTypeW(w "$ForgePathPrefix") i .r0'
    ${If} $0 != 3
      StrCpy $ForgeValidationError "Forge AI requires a local fixed drive. Network, removable, and unknown drive types are not supported."
      Return
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::GetFileAttributesW(w "$ForgePathPrefix") i .r0 ?e'
  Pop $1
  StrCpy $ForgePathAttributes $0
  ${If} $ForgePathAttributes == -1
    ; Only genuinely absent path components may be created by the installer.
    ; Access denied and all other lookup failures must not bypass path checks.
    ${If} $1 != 2
    ${AndIf} $1 != 3
      StrCpy $ForgeValidationError "Could not safely inspect a destination path component. Choose a folder you can access."
      Return
    ${EndIf}
  ${Else}
    IntOp $0 $ForgePathAttributes & 0x400
    ${If} $0 != 0
      StrCpy $ForgeValidationError "The destination path contains a symbolic link or reparse point. Choose a normal local folder."
      Return
    ${EndIf}
    IntOp $0 $ForgePathAttributes & 0x10
    ${If} $0 == 0
      StrCpy $ForgeValidationError "A destination path component is not a folder. Choose a normal local folder."
      Return
    ${EndIf}
  ${EndIf}
FunctionEnd
!macroend

!macro ForgeDefineTreeScanner PREFIX
Function ${PREFIX}ForgeScanInstalledTree
  StrCpy $ForgeValidationError ""
  Push "$INSTDIR"
  Call ${PREFIX}ForgeScanDirectory
FunctionEnd

Function ${PREFIX}ForgeScanDirectory
  Exch $ForgeScanDirectory
  Push $ForgeScanHandle
  Push $ForgeScanName
  Push $ForgeScanEntry
  Push $ForgeScanAttributes
  Push $ForgeScanOwned

  ClearErrors
  FindFirst $ForgeScanHandle $ForgeScanName "$ForgeScanDirectory\*"
  ${IfNot} ${Errors}
    ${Do}
      ${If} $ForgeScanName != "."
      ${AndIf} $ForgeScanName != ".."
        StrCpy $ForgeScanEntry "$ForgeScanDirectory\$ForgeScanName"
        System::Call 'kernel32::GetFileAttributesW(w "$ForgeScanEntry") i .r0'
        StrCpy $ForgeScanAttributes $0
        IntOp $0 $ForgeScanAttributes & 0x400
        ${If} $0 != 0
          StrCpy $ForgeValidationError "The install tree contains a symbolic link or reparse point. No files were removed."
          Goto forge_scan_finished
        ${EndIf}
        !insertmacro ForgeCheckOwnedPath "$ForgeScanEntry" $ForgeScanOwned
        ${If} $ForgeScanOwned != "1"
          StrCpy $ForgeValidationError "The install folder contains content Forge AI does not own. It was left untouched; move it elsewhere before upgrading or uninstalling."
          Goto forge_scan_finished
        ${EndIf}
        IntOp $0 $ForgeScanAttributes & 0x10
        ${If} $0 == 0
          StrCpy $ForgePathPrefix "$ForgeScanEntry"
          Call ForgeCheckHardLinkCount
          ${If} $ForgeValidationError != ""
            Goto forge_scan_finished
          ${EndIf}
        ${EndIf}
        IntOp $0 $ForgeScanAttributes & 0x10
        ${If} $0 != 0
          Push "$ForgeScanEntry"
          Call ${PREFIX}ForgeScanDirectory
          ${If} $ForgeValidationError != ""
            Goto forge_scan_finished
          ${EndIf}
        ${EndIf}
      ${EndIf}
      ClearErrors
      FindNext $ForgeScanHandle $ForgeScanName
      ${If} ${Errors}
        !insertmacro ForgeProbeFindNextError $ForgeScanHandle $0
        ${If} $0 != 18
          StrCpy $ForgeValidationError "Could not safely inspect the installed file tree. No files were removed."
          Goto forge_scan_finished
        ${EndIf}
        StrCpy $ForgeScanName ""
      ${EndIf}
    ${LoopWhile} $ForgeScanName != ""
    ClearErrors
    FindClose $ForgeScanHandle
    Goto forge_scan_restore
  ${Else}
    ; A genuinely empty directory is valid, but an inaccessible or missing
    ; registered subtree is not evidence that the install tree is safe.
    !insertmacro ForgeProbeFindFirstError "$ForgeScanDirectory" $0
    ${If} $0 == 2
      System::Call 'Kernel32::GetFileAttributesW(w "$ForgeScanDirectory") i .r1 ?e'
      Pop $2
      ${If} $1 == -1
        StrCpy $ForgeValidationError "Could not safely inspect the installed file tree. No files were removed."
        ${If} $2 == 2
        ${OrIf} $2 == 3
          StrCpy $ForgeValidationError "The registered install tree is missing or inaccessible. No files were removed."
        ${EndIf}
      ${Else}
        IntOp $1 $1 & 0x10
        ${If} $1 == 0
          StrCpy $ForgeValidationError "The registered install tree contains a non-folder path. No files were removed."
        ${EndIf}
      ${EndIf}
    ${Else}
      StrCpy $ForgeValidationError "Could not safely inspect the installed file tree. No files were removed."
    ${EndIf}
    Goto forge_scan_restore
  ${EndIf}

  forge_scan_finished:
  FindClose $ForgeScanHandle
  forge_scan_restore:
  Pop $ForgeScanOwned
  Pop $ForgeScanAttributes
  Pop $ForgeScanEntry
  Pop $ForgeScanName
  Pop $ForgeScanHandle
  Pop $ForgeScanDirectory
FunctionEnd
!macroend

!macro customHeader
!ifdef BUILD_UNINSTALLER
  !insertmacro ForgeDefinePathComponentChecker "un."
  !insertmacro ForgeDefineHardLinkChecker "un."
  Function un.ForgeCheckOwnedPathReparse
    System::Call 'kernel32::GetFileAttributesW(w "$ForgePathPrefix") i .r0 ?e'
    Pop $1
    StrCpy $ForgePathAttributes $0
    ${If} $ForgePathAttributes == -1
      ${If} $1 != 2
      ${AndIf} $1 != 3
        StrCpy $ForgeValidationError "Could not safely inspect a Forge-owned install path. No files were removed."
      ${EndIf}
    ${Else}
      IntOp $0 $ForgePathAttributes & 0x400
      ${If} $0 != 0
        StrCpy $ForgeValidationError "A Forge-owned install path became a symbolic link or reparse point. No files were removed."
      ${EndIf}
    ${EndIf}
  FunctionEnd
  Function un.ForgeGetInQuotes
    Exch $R0
    Push $R1
    Push $R2
    Push $R3
    StrCpy $R2 -1
    IntOp $R2 $R2 + 1
    un_forge_find_open_quote:
      StrCpy $R3 $R0 1 $R2
      StrCmp $R3 "" un_forge_quotes_done
      StrCmp $R3 '"' un_forge_open_quote_found
      IntOp $R2 $R2 + 1
      Goto un_forge_find_open_quote
    un_forge_open_quote_found:
    IntOp $R2 $R2 + 1
    StrCpy $R0 $R0 "" $R2
    StrCpy $R2 0
    un_forge_find_close_quote:
      StrCpy $R3 $R0 1 $R2
      StrCmp $R3 "" un_forge_quotes_done
      StrCmp $R3 '"' un_forge_close_quote_found
      IntOp $R2 $R2 + 1
      Goto un_forge_find_close_quote
    un_forge_close_quote_found:
    StrCpy $R0 $R0 $R2
    Goto un_forge_quotes_return
    un_forge_quotes_done:
    StrCpy $R0 ""
    un_forge_quotes_return:
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd
  Function un.ForgeValidateUninstallTarget
    StrCpy $ForgeValidationError ""
    GetFullPathName $ForgeCanonicalPath "$INSTDIR"
    StrCpy $6 "0"

    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $0 != ""
      GetFullPathName $0 "$0"
      System::Call 'kernel32::lstrcmpiW(w "$0", w "$ForgeCanonicalPath") i .r1'
      ${If} $1 != 0
        StrCpy $ForgeValidationError "This uninstaller target does not match the registered Forge AI installation. No files were removed."
        Return
      ${EndIf}
      ReadRegStr $2 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
      ${If} $2 == ""
        StrCpy $ForgeValidationError "The registered Forge AI installation has no uninstaller registration. No files were removed."
        Return
      ${EndIf}
      !insertmacro ForgeValidateUninstallerRegistration HKCU
      ${If} $ForgeValidationError != ""
        Return
      ${EndIf}
      StrCpy $6 "1"
    ${EndIf}

    ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $0 != ""
      GetFullPathName $0 "$0"
      System::Call 'kernel32::lstrcmpiW(w "$0", w "$ForgeCanonicalPath") i .r1'
      ${If} $1 != 0
        StrCpy $ForgeValidationError "This uninstaller target does not match the registered machine-wide Forge AI installation. No files were removed."
        Return
      ${EndIf}
      ReadRegStr $2 HKLM "${UNINSTALL_REGISTRY_KEY}" UninstallString
      ${If} $2 == ""
        StrCpy $ForgeValidationError "The registered machine-wide Forge AI installation has no uninstaller registration. No files were removed."
        Return
      ${EndIf}
      !insertmacro ForgeValidateUninstallerRegistration HKLM
      ${If} $ForgeValidationError != ""
        Return
      ${EndIf}
      StrCpy $6 "1"
    ${EndIf}

    ${If} $6 != "1"
      StrCpy $ForgeValidationError "No matching Forge AI installation is registered for this uninstall target. No files were removed."
    ${EndIf}
  FunctionEnd
!else
  !insertmacro ForgeDefineHardLinkChecker ""
  !insertmacro ForgeDefineInstallerFunctions
  !insertmacro ForgeDefinePathComponentChecker ""
  !insertmacro ForgeDefineTreeScanner ""
!endif
!macroend

!macro customRemoveFiles
  Call un.ForgeCheckPathComponents
  ${If} $ForgeValidationError == ""
    Call un.ForgeValidateUninstallTarget
  ${EndIf}
  ${If} $ForgeValidationError == ""
    !insertmacro ForgeCheckOwnedPathsForReparse
  ${EndIf}
  ${If} $ForgeValidationError != ""
    ${If} ${Silent}
      SetErrorLevel 2
      Abort
    ${Else}
      MessageBox MB_ICONSTOP "$ForgeValidationError"
      Abort
    ${EndIf}
  ${EndIf}

  ; Delete only files from the package-time manifest. Empty-directory removal
  ; is nonrecursive, so user-added content is retained and keeps its directory.
  SetOutPath $TEMP
  !insertmacro ForgeDeleteOwnedFiles
  !insertmacro ForgeRemoveOwnedDirectories
  RMDir "$INSTDIR"
!macroend

!macro customInstall
  ; The tree was checked as empty or as a clean same-location Forge upgrade.
  ; Grant sandbox RX without resetting any ACLs or recursing into unowned data.
  ExecWait '"$SYSDIR\icacls.exe" "$INSTDIR" /grant *S-1-15-2-1:(OI)(CI)(RX) /Q' $0
  ${If} $0 != 0
    StrCpy $ForgeFailureStage "install-root-acl"
    StrCpy $ForgeFailurePath "(install root)"
    StrCpy $ForgeFailureCode "$0"
    StrCpy $ForgeValidationError "Forge AI could not grant Windows sandbox read access for the install root. Installation cannot continue."
    !insertmacro ForgeAclFailure
  ${EndIf}
  !insertmacro ForgeGrantOwnedFileAcls
  DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "ForgeLastInstallFailure"
  ClearErrors
!macroend
