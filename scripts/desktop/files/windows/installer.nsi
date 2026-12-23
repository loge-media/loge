; The Windows installer of Loge Desktop (scripts/desktop/build.ts runs makensis with VERSION, SOURCE, OUTFILE, SIZE_KB, ICON).
; For this user only: no administrator, no UAC prompt. The program goes to %LOCALAPPDATA%\Programs\Loge, the data stays in
; %LOCALAPPDATA%\Loge, also across an update and, unless asked, an uninstall.
Unicode true
SetCompressor /SOLID lzma
SetCompressorDictSize 64
RequestExecutionLevel user
ManifestDPIAware true

!include "MUI2.nsh"
!include "FileFunc.nsh"

Name "Loge"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\Loge"
BrandingText "Loge ${VERSION}"
!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\Loge.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Open Loge"
!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\Loge"

!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "German"

VIProductVersion "0.0.0.0"
VIAddVersionKey /LANG=0 "ProductName" "Loge"
VIAddVersionKey /LANG=0 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=0 "FileDescription" "Loge Desktop installer"
VIAddVersionKey /LANG=0 "LegalCopyright" "AGPL-3.0-only; the programs in it have their own licences"
VIAddVersionKey /LANG=0 "FileVersion" "${VERSION}"

;  A running Loge holds its files: close its window and end it, and replace or remove nothing while it still runs.
!macro QuitLoge
  IfFileExists "$INSTDIR\Loge.exe" 0 +7
    ClearErrors
    ExecWait '"$INSTDIR\Loge.exe" --quit' $0
    IfErrors +2
    StrCmp $0 "0" +3
    MessageBox MB_OK|MB_ICONSTOP "Loge is still running. Quit it (close its window), then try again." /SD IDOK
    Abort
!macroend

; only what the installer puts there: a data folder somebody moved into it (LOGE_DESKTOP_DATA) stays
!macro RemoveProgram
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\runtime"
  RMDir /r "$INSTDIR\licenses"
  Delete "$INSTDIR\Loge.exe"
  Delete "$INSTDIR\Loge.exe.config"
  Delete "$INSTDIR\loge-desktop.cmd"
  Delete "$INSTDIR\splash.html"
  Delete "$INSTDIR\version"
  Delete "$INSTDIR\Microsoft.Web.WebView2.Core.dll"
  Delete "$INSTDIR\Microsoft.Web.WebView2.WinForms.dll"
  Delete "$INSTDIR\WebView2Loader.dll"
!macroend

Section "Loge"
  ; "/S /EXTRACT /D=folder": only the files, into a folder that is not there yet. Loge's update unpacks this way
  ; right before it swaps the folders (src/desktop/update/program.ts); start menu and registry stay as they are.
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/EXTRACT" $R1
  IfErrors install
  IfFileExists "$INSTDIR\*.*" 0 files
    SetErrorLevel 3
    Quit
  install:
  StrCpy $R1 "install"
  !insertmacro QuitLoge
  ; what an older version had and this one has not must not stay
  !insertmacro RemoveProgram
  files:
  SetOutPath "$INSTDIR"
  ClearErrors
  File /r "${SOURCE}\*.*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  StrCmp $R1 "install" shortcuts
  ; "Quit" by itself counts as cancelled: 2
  SetErrorLevel 0
  IfErrors 0 +2
    SetErrorLevel 4
  Quit
  shortcuts:
  CreateShortcut "$SMPROGRAMS\Loge.lnk" "$INSTDIR\Loge.exe"
  CreateShortcut "$DESKTOP\Loge.lnk" "$INSTDIR\Loge.exe"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayName" "Loge"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL}" "Publisher" "Loge"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayIcon" "$INSTDIR\Loge.exe"
  WriteRegStr HKCU "${UNINSTALL}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL}" "URLInfoAbout" "https://github.com/loge-media/loge"
  WriteRegDWORD HKCU "${UNINSTALL}" "EstimatedSize" ${SIZE_KB}
  WriteRegDWORD HKCU "${UNINSTALL}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  !insertmacro QuitLoge
  Delete "$SMPROGRAMS\Loge.lnk"
  Delete "$DESKTOP\Loge.lnk"
  DeleteRegKey HKCU "${UNINSTALL}"
  !insertmacro RemoveProgram
  Delete "$INSTDIR\Uninstall.exe"
  ; empty only
  RMDir "$INSTDIR"
  ; settings, sign-ins, Jellyfin's library: only when asked
  MessageBox MB_YESNO|MB_ICONQUESTION "Also remove Loge's settings and data ($LOCALAPPDATA\Loge)?" /SD IDNO IDNO keep
    RMDir /r "$LOCALAPPDATA\Loge"
  keep:
SectionEnd
