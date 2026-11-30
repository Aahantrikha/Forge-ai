!macro customInstall
  ; Remove stale AppContainer package SIDs inherited by per-user Windows
  ; install trees, then grant the sandbox's well-known package group read access.
  ; Fail the installation if either ACL operation fails.
  ExecWait '"$SYSDIR\icacls.exe" "$INSTDIR" /reset /T /C /Q' $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "Forge AI could not reset stale Windows sandbox permissions for $INSTDIR. Installation cannot continue."
    Abort
  ${EndIf}
  ExecWait '"$SYSDIR\icacls.exe" "$INSTDIR" /grant *S-1-15-2-1:(OI)(CI)(RX) /T /C /Q' $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "Forge AI could not grant Windows sandbox read access for $INSTDIR. Installation cannot continue."
    Abort
  ${EndIf}
!macroend
