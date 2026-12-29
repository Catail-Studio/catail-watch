; Up to 0.1.1 the app was called Catail NearRoom and installed under that name. After this
; install, the old copy is removed quietly so the two don't sit side by side. Its settings are
; left in place; the app brings them over on first use.
!macro NSIS_HOOK_POSTINSTALL
  ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Catail NearRoom" "UninstallString"
  StrCmp $R0 "" +2 0
  ExecWait '$R0 /S'
!macroend
