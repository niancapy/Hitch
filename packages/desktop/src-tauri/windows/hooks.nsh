; Hitch NSIS installer hooks for clean in-place overwrite upgrade and uninstall.
; 1. Stop the desktop host first so its Windows JobObject (ManagedChild) cleanly
;    reaps any hitchd child process it spawned, avoiding a second prompt.
; 2. Wait briefly for file handles to release, then stop any standalone
;    $INSTDIR\hitchd.exe still holding the binary open, without touching hitchd
;    instances running from other locations (e.g. dev checkouts).

!macro NSIS_HOOK_PREINSTALL
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    Sleep 300
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\hitchd.exe"
    !insertmacro CheckIfAppIsRunning "$INSTDIR\hitchd.exe" "Hitch Daemon"
    Sleep 300
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    Sleep 300
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\hitchd.exe"
    !insertmacro CheckIfAppIsRunning "$INSTDIR\hitchd.exe" "Hitch Daemon"
    Sleep 300
  ${EndIf}
!macroend
