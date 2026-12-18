; Hooks electron-builder runs inside its own installer and uninstaller (nsis.include, build/installer.nsh).
;
; The installer keeps a copy of itself, 120 MB, in %LOCALAPPDATA%\halo-bot-updater for electron-updater to
; patch the next version against. Halo has no updater, so the copy is never read, and the uninstaller left
; it behind: scripts/verify-install.mjs found it there after the app was gone.

!macro customInstall
  !ifdef APP_INSTALLER_STORE_FILE
    Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    ; Only if it is empty: anything else in it is not ours to take.
    RMDir "$LOCALAPPDATA\halo-bot-updater"
  !endif
!macroend

!macro customUnInstall
  ; An update runs the old uninstaller first; what the new installer does after it is its own business.
  ${ifNot} ${isUpdated}
    !ifdef APP_INSTALLER_STORE_FILE
      Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    !endif
    RMDir "$LOCALAPPDATA\halo-bot-updater"
  ${endIf}
!macroend
