; Force per-user installation mode.
; The assisted installer otherwise shows an "all users / only for me" page and
; defaults to the previous install mode. Mixing the two modes produces two copies
; (HKLM path vs HKCU default path under %LOCALAPPDATA%\Programs) and two desktop
; shortcuts, so pin the mode instead of letting the user pick it by accident.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
