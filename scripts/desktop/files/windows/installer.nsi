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
!define MUI_FINISHPAGE_RUN_TEXT "$(OpenLoge)"
!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\Loge"

!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
; the last page says what became of the data
Var Outcome
!define MUI_FINISHPAGE_TEXT "$Outcome"
!define MUI_FINISHPAGE_TEXT_LARGE
!insertmacro MUI_UNPAGE_FINISH
; Windows' own language picks one; English for every other
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "German"

LangString OpenLoge ${LANG_ENGLISH} "Open Loge"
LangString OpenLoge ${LANG_GERMAN} "Loge öffnen"
LangString StillRuns ${LANG_ENGLISH} "Loge is still running. Quit it (close its window), then try again."
LangString StillRuns ${LANG_GERMAN} "Loge läuft noch. Bitte beenden (das Fenster schließen) und dann nochmals versuchen."
LangString DeleteData ${LANG_ENGLISH} "Also delete your settings and data?$\r$\n$\r$\nThis deletes for good: your settings and sign-ins, the library, and what you have watched.$\r$\n$\r$\nWith No, all of it stays in $LOCALAPPDATA\Loge and is there again when you install Loge later."
LangString DeleteData ${LANG_GERMAN} "Auch die Einstellungen und Daten löschen?$\r$\n$\r$\nDas löscht endgültig: Einstellungen und Anmeldungen, die Bibliothek und was schon gesehen wurde.$\r$\n$\r$\nMit Nein bleibt alles in $LOCALAPPDATA\Loge und ist nach einer neuen Installation wieder da."
LangString Removed ${LANG_ENGLISH} "Loge has been removed from this computer."
LangString Removed ${LANG_GERMAN} "Loge ist von diesem Computer entfernt."
LangString DataKept ${LANG_ENGLISH} "Your settings and data are still here:$\r$\n$LOCALAPPDATA\Loge$\r$\n$\r$\nLoge uses them again when you install it later. If you no longer need them, delete this folder."
LangString DataKept ${LANG_GERMAN} "Die Einstellungen und Daten sind noch hier:$\r$\n$LOCALAPPDATA\Loge$\r$\n$\r$\nNach einer neuen Installation verwendet Loge sie wieder. Werden sie nicht mehr gebraucht, kann dieser Ordner gelöscht werden."
LangString DataDeleted ${LANG_ENGLISH} "Your settings and data are deleted, too."
LangString DataDeleted ${LANG_GERMAN} "Auch die Einstellungen und Daten sind gelöscht."
LangString DataLeft ${LANG_ENGLISH} "Some of your data could not be deleted, because another program is using it. Please delete this folder yourself:$\r$\n$LOCALAPPDATA\Loge"
LangString DataLeft ${LANG_GERMAN} "Ein Teil der Daten ließ sich nicht löschen, weil ein anderes Programm sie benutzt. Bitte diesen Ordner selbst löschen:$\r$\n$LOCALAPPDATA\Loge"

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
    MessageBox MB_OK|MB_ICONSTOP "$(StillRuns)" /SD IDOK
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
  StrCpy $Outcome "$(Removed)"
  IfFileExists "$LOCALAPPDATA\Loge\*.*" 0 done
  ; settings, sign-ins, Jellyfin's library: only when asked. "No" is what Enter answers, and what "/S" takes for the answer.
  MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$(DeleteData)" /SD IDNO IDYES delete
    StrCpy $Outcome "$Outcome$\r$\n$\r$\n$(DataKept)"
    Goto done
  delete:
    RMDir /r "$LOCALAPPDATA\Loge"
    IfFileExists "$LOCALAPPDATA\Loge\*.*" left
    StrCpy $Outcome "$Outcome$\r$\n$\r$\n$(DataDeleted)"
    Goto done
  left:
    StrCpy $Outcome "$Outcome$\r$\n$\r$\n$(DataLeft)"
  done:
SectionEnd
