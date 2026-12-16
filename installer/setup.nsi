; setup.nsi - Enterprise Ontology Platform Windows installer (ASCII only; Chinese strings live in PS-generated .bat/.lnk)
!define PRODUCT_NAME "Enterprise Ontology Platform"
!define PRODUCT_VERSION "2.0.0"
!define PRODUCT_PUBLISHER "lifengss"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCT_NAME}"

Unicode true
Name "${PRODUCT_NAME} ${PRODUCT_VERSION}"
OutFile "dist\OntologyPlatform-Setup-${PRODUCT_VERSION}.exe"
; 2026-10-30 remote report: NSIS is a 32-bit process -> without SetRegView 64 the ARP
; (Add/Remove Programs) entry is written to WOW6432Node and may NOT appear in the
; Windows 11 Settings "Installed apps" list. SetRegView 64 is applied INSIDE the sections
; below (it is not valid at top level). InstallDirRegKey (page init) reads the default
; 32-bit view, so the -install section also mirrors InstallDir there for upgrades.
; InstallDir: registry first (keeps the original path on upgrade/reinstall,
; compatible with older Program Files installs); otherwise default to the
; current user's LOCALAPPDATA\Programs (2026-10-30: on some machines file
; creation under the protected Program Files tree is blocked / permission
; denied and the install fails; users may still pick Program Files manually)
InstallDir "$LOCALAPPDATA\Programs\OntologyPlatform"
InstallDirRegKey HKLM "${UNINST_KEY}" "InstallDir"
RequestExecutionLevel admin
SetCompressor /SOLID lzma

Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section -install
  SectionIn RO
  ; 2026-11-23 update/patch mode: detect an existing install and branch the messaging.
  ; File /r OVERLAYS program files (backend/frontend/scripts/docs) without deleting
  ; anything - user data (backend\data, auth accounts) is NOT part of the payload and
  ; survives; deps are skipped by markers inside install-deps.ps1; ports are reused
  ; from the existing runtime-config.json. So an existing install gets an in-place
  ; update, a fresh dir gets a full install.
  SetRegView 64
  SetOutPath "$INSTDIR"
  StrCpy $R8 "fresh"
  IfFileExists "$INSTDIR\scripts\runtime-config.json" 0 +2
    StrCpy $R8 "upgrade"
  ; update mode: stop running services best-effort BEFORE overlaying program files
  ; (running uvicorn/java/postgres would lock files and break the overlay)
  StrCmp $R8 "upgrade" 0 +2
  ExecWait 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\scripts\stop-services.ps1" -InstallDir "$INSTDIR"'
  File /r "payload\*.*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
  WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\icons\start.ico"
  WriteRegStr HKLM "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  ; silent uninstall (matches: Uninstall.exe /S _?=<dir>)
  WriteRegStr HKLM "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S _?=$INSTDIR'
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1
  WriteRegStr HKLM "${UNINST_KEY}" "InstallDir" "$INSTDIR"
  ; mirror InstallDir into the 32-bit view: InstallDirRegKey (line 16) runs at directory-page
  ; init with the default 32-bit view, before any section calls SetRegView 64.
  SetRegView 32
  WriteRegStr HKLM "${UNINST_KEY}" "InstallDir" "$INSTDIR"
  SetRegView 64

  StrCmp $R8 "upgrade" .upgradeMsg
  MessageBox MB_OK "Platform files have been deployed to the target directory.$\r$\nNext: auto port detection/re-assignment and dependency provisioning (JDK / Python / Postgres / Neo4j).$\r$\nThis may take 3-10 minutes. NOTE: this installer window will APPEAR FROZEN while the$\r$\nblack command console runs - that is normal, watch the console for progress.$\r$\nIf it hangs for more than ~10 minutes you may close the console window and check the log.$\r$\nLog: <install dir>\logs\install.log"
  Goto .msgDone
.upgradeMsg:
  MessageBox MB_OK "Existing installation detected - UPDATE mode.$\r$\n$\r$\nProgram files (backend / frontend / scripts / docs) have been updated in place.$\r$\nYour data is preserved: business data (backend\data), login accounts, database$\r$\nfiles and ports from the previous install are all kept (dependencies already$\r$\nprovisioned are skipped, so this pass is fast).$\r$\n$\r$\nNOTE: this installer window will APPEAR FROZEN while the black command console$\r$\nruns - that is normal. Stop the platform services before updating if possible$\r$\n(stop-platform.bat), then start them again after the update.$\r$\nLog: <install dir>\logs\install.log"
.msgDone:

  ; Launch via post-install.bat (2026-10-30 field report: inline powershell command
  ; line flashes and closes with no visible error when the script fails; the bat
  ; keeps the window open on non-zero exit and points to the log files).
  ; 2026-11-20: pass /S in silent installs so the bat skips its interactive pause
  ; (otherwise a silent unattended failure hangs the installer forever).
  IfSilent 0 +2
    StrCpy $R9 "/S"
  ExecWait '"$INSTDIR\scripts\post-install.bat" $R9'
  ; Success/failure is decided by the result file written by the script (positive confirmation):
  ; Status=OK only when the whole provisioning run truly finished. A missing file means the
  ; console was closed / the script crashed - treat as failure in all non-OK cases.
  ReadINIStr $R0 "$INSTDIR\logs\install-result.ini" "Result" "Status"
  StrCmp $R0 "OK" .depOk
  ReadINIStr $R1 "$INSTDIR\logs\install-result.ini" "Result" "Message"
  StrCmp $R1 "" .depNoResult
  MessageBox MB_ICONSTOP "Install configuration FAILED.$\r$\n$R1$\r$\nSee log: <install dir>\logs\install.log$\r$\nRetry: close any leftover console/installer processes, then re-run$\r$\n<install dir>\scripts\install-deps.ps1 as admin. Or uninstall first (<install dir>\Uninstall.exe)$\r$\nand run this setup again."
  Goto .installEnd
.depNoResult:
  MessageBox MB_ICONSTOP "Install configuration did NOT finish (no result reported - the console window may have been closed, or the script crashed).$\r$\nSee log: <install dir>\logs\install.log$\r$\nRetry: close any leftover console/installer processes, then re-run$\r$\n<install dir>\scripts\install-deps.ps1 as admin. Or uninstall first (<install dir>\Uninstall.exe)$\r$\nand run this setup again."
  Goto .installEnd
.depOk:
  StrCmp $R8 "upgrade" .upgradeDone
  MessageBox MB_ICONINFORMATION "Installation completed.$\r$\n$\r$\nDefault login account: admin$\r$\nInitial password: 123456a?$\r$\nA password change is FORCED at first login (old password expires immediately).$\r$\n$\r$\nNote: ports may have been re-assigned automatically if defaults were busy.$\r$\nEntry URLs: see <install dir>\scripts\runtime-config.json$\r$\nStart/Stop: desktop shortcuts (Chinese names) or start-platform.bat / stop-platform.bat"
  Goto .installEnd
.upgradeDone:
  MessageBox MB_ICONINFORMATION "Update completed.$\r$\n$\r$\nProgram files were updated in place; your data, accounts and ports are unchanged.$\r$\nEntry URLs: see <install dir>\scripts\runtime-config.json$\r$\nStart the platform with the desktop shortcuts or start-platform.bat."
.installEnd:
SectionEnd

Section "Uninstall"
  ; 2026-10-30 remote report: match the 64-bit ARP hive used by -install
  SetRegView 64
  ; stop services best-effort (ignore failure)
  ExecWait 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\scripts\stop-services.ps1" -InstallDir "$INSTDIR"'
  ; 2026-10-30 remote report: a residual cmd.exe (left by start-platform.bat with its CWD
  ; stuck in the install dir) kept the folder locked, so RMDir failed. Run the cleanup
  ; script first: it kills those processes AND deletes shortcuts by resolved .lnk target
  ; (avoids the PS 5.1 Chinese-name encoding mismatch). Best effort - ignore failure.
  ExecWait 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\scripts\uninstall-cleanup.ps1" -InstallDir "$INSTDIR"'
  ; database/data OUTSIDE the install dir: ask the user (backup recommended before delete)
  ; NOTE: $ALLUSERSPROFILE / $COMMONAPPDATA are NOT built-in NSIS vars in v3.12
  ; (verified: they pass through as literals). Read ProgramData from registry instead.
  ReadRegStr $R0 HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion" ProgramData
  StrCmp $R0 "" 0 +2
  StrCpy $R0 "C:\ProgramData"
  IfFileExists "$R0\OntologyPlatform" 0 .skipDbAsk
  MessageBox MB_YESNO|MB_ICONQUESTION "A database and data directory lives OUTSIDE the install directory:$\r$\n$\r$\n  $R0\OntologyPlatform$\r$\n$\r$\nIt contains PostgreSQL data and logs, and Neo4j temp files. The Neo4j graph data and the Fuseki dataset inside the install directory are removed with the install directory in any case.$\r$\n$\r$\nIf you still need the data, back it up first.$\r$\n$\r$\n[Yes] delete it    [No] keep it" IDNO .skipDbAsk
  RMDir /r "$R0\OntologyPlatform"
  IfErrors 0 +2
  MessageBox MB_ICONSTOP "The data directory could not be fully removed (some files may be in use). Please check and delete manually:$\r$\n$R0\OntologyPlatform"
.skipDbAsk:
  ; shortcuts: primary = actual recorded path (may have fallen back to public desktop / install dir)
  ReadINIStr $R2 "$INSTDIR\scripts\install-config.ini" "Shortcuts" "StartLnkPath"
  IfFileExists "$R2" 0 +2
  Delete "$R2"
  ReadINIStr $R2 "$INSTDIR\scripts\install-config.ini" "Shortcuts" "StopLnkPath"
  IfFileExists "$R2" 0 +2
  Delete "$R2"
  ; fallbacks by name: user desktop + public desktop (older builds only recorded names)
  ReadINIStr $R0 "$INSTDIR\scripts\install-config.ini" "Shortcuts" "StartLnk"
  ReadINIStr $R1 "$INSTDIR\scripts\install-config.ini" "Shortcuts" "StopLnk"
  IfFileExists "$DESKTOP\$R0" 0 +2
  Delete "$DESKTOP\$R0"
  IfFileExists "$DESKTOP\$R1" 0 +2
  Delete "$DESKTOP\$R1"
  IfFileExists "C:\Users\Public\Desktop\$R0" 0 +2
  Delete "C:\Users\Public\Desktop\$R0"
  IfFileExists "C:\Users\Public\Desktop\$R1" 0 +2
  Delete "C:\Users\Public\Desktop\$R1"
  RMDir /r "$INSTDIR"
  ; clean ARP entry from BOTH registry views (older builds may have written WOW6432Node)
  DeleteRegKey HKLM "${UNINST_KEY}"
  SetRegView 32
  DeleteRegKey HKLM "${UNINST_KEY}"
  SetRegView 64
  ; Leftover feedback (2026-10-30 remote machine report: install dir not fully
  ; removed after uninstall with no notice at all) - usually files still in use
  ; (console/IDE holding files, services not fully stopped): tell the user to
  ; clean up manually or after a reboot
  IfFileExists "$INSTDIR" 0 .noLeftover
  MessageBox MB_ICONEXCLAMATION "The install directory could not be fully removed (some files may still be in use):$\r$\n$INSTDIR$\r$\n$\r$\nClose any console/IDE windows holding files in it (and make sure all platform services are stopped), then delete the folder manually - or delete it after a reboot."
.noLeftover:
SectionEnd
