; Hooks electron-builder runs inside its own installer and uninstaller (nsis.include, build/installer.nsh).
;
; The installer keeps a copy of itself, 120 MB, in %LOCALAPPDATA%\halo-bot-updater for electron-updater to
; patch the next version against. Halo has no updater, so the copy is never read, and the uninstaller left
; it behind: scripts/verify-install.mjs found it there after the app was gone.
;
; The copy is put in the user's own local app data even when the app is installed for all users, so the
; context is switched to the user's for the delete, as electron-builder does around its own copy.
; Windows resolves the "\.." itself, which keeps the folder's name in one place: electron-builder's.

!macro haloForgetInstallerCopy
  !ifdef APP_INSTALLER_STORE_FILE
    ${if} $installMode == "all"
      SetShellVarContext current
    ${endif}
    Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    ; Only if it is empty: anything else in it is not ours to take.
    RMDir "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}\.."
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
    ClearErrors
  !endif
!macroend

!macro customInstall
  !insertmacro haloForgetInstallerCopy
!macroend

!macro customUnInstall
  ; An update runs the old uninstaller first; what the new installer does after it is its own business.
  ${ifNot} ${isUpdated}
    !insertmacro haloForgetInstallerCopy
  ${endIf}
!macroend
