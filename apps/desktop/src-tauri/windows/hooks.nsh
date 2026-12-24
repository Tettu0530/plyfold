; Open Artifact's background process (artifact\node\win32-*.exe) keeps running after Plyfold quits, and Windows does not
; let a running program be overwritten or deleted. Stop the copies in this install folder before touching the files.
; PowerShell asks WMI for the paths: this installer is 32-bit, and a 32-bit process cannot read them from the processes.
; The folder goes through the environment, so no character in it needs escaping.
!macro PLYFOLD_STOP_ARTIFACT
  ; Plyfold itself first, or it would start the process again
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  System::Call 'kernel32::SetEnvironmentVariable(t "PLYFOLD_NODE_DIR", t "$INSTDIR\artifact\node\")'
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$p = @(Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$env:PLYFOLD_NODE_DIR, 'OrdinalIgnoreCase') }); $$p | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; $$p | ForEach-Object { Wait-Process -Id $$_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue }"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro PLYFOLD_STOP_ARTIFACT
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro PLYFOLD_STOP_ARTIFACT
!macroend
