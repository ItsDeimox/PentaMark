# PentaMark portable launcher. Replaces electron-builder's portable.nsi, which on
# every launch unpacked the whole app twice into TEMP (about 700 MB of writes) and
# deleted a fixed directory first: a second impatient click destroyed the files of
# the copy that was still opening. Installed by scripts/prepare-portable.mjs.
#
# The app is unpacked once per build into %LOCALAPPDATA%\PentaMark\app\<build>.
# The app itself writes .pronto after its window opens, so a copy interrupted by
# a power loss is never reused.
!include "common.nsh"
!include "LogicLib.nsh"

CRCCheck off
WindowIcon Off
AutoCloseWindow True
RequestExecutionLevel ${REQUEST_EXECUTION_LEVEL}

Function .onInit
  !insertmacro check64BitAndSetRegView
FunctionEnd

Function .onGUIInit
  InitPluginsDir
  File /oname=$PLUGINSDIR\splash.bmp "${SPLASH_IMAGE}"
  BgImage::SetBg $PLUGINSDIR\splash.bmp
  BgImage::Redraw
FunctionEnd

Section
  HideWindow
  ReadEnvStr $R7 PENTAMARK_APP_CACHE # Only for isolated tests.
  ${if} $R7 == ""
    StrCpy $R7 "$LOCALAPPDATA\PentaMark\app"
  ${endif}
  StrCpy $INSTDIR "$R7\${UNPACK_DIR_NAME}"

  ${if} ${FileExists} "$INSTDIR\.pronto"
  ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Goto launch
  ${endif}

  # One unpacking at a time. The first click already shows its own splash.
  System::Call 'kernel32::CreateMutex(p 0, i 1, t "PentaMarkPortable-${UNPACK_DIR_NAME}") p .R8 ?e'
  Pop $R9
  ${if} $R9 = 183
    BgImage::Destroy
    Quit
  ${endif}

  ${if} ${FileExists} "$INSTDIR\*.*"
    # Renaming fails while a program inside is running: then just use that copy.
    RMDir /r "$INSTDIR.velho"
    ClearErrors
    Rename "$INSTDIR" "$INSTDIR.velho"
    ${if} ${Errors}
      Goto unpacked
    ${endif}
    RMDir /r "$INSTDIR.velho"
  ${endif}

  RMDir /r "$INSTDIR.novo"
  ClearErrors
  SetOutPath "$INSTDIR.novo"
  ${if} ${Errors}
    Goto failed
  ${endif}
  SetCompress off
  File "/oname=$PLUGINSDIR\app.7z" "${APP_64}"
  SetCompress "${COMPRESS}"
  Nsis7z::Extract "$PLUGINSDIR\app.7z"
  Delete "$PLUGINSDIR\app.7z"
  SetOutPath "$PLUGINSDIR"
  ${ifNot} ${FileExists} "$INSTDIR.novo\${APP_EXECUTABLE_FILENAME}"
  ${orIfNot} ${FileExists} "$INSTDIR.novo\resources\app.asar"
  ${orIfNot} ${FileExists} "$INSTDIR.novo\resources\local-dist\index.html"
    Goto failed
  ${endif}
  # Antivirus scanners keep new files open for a moment.
  StrCpy $R6 0
  rename:
    ClearErrors
    Rename "$INSTDIR.novo" "$INSTDIR"
    ${if} ${Errors}
      IntOp $R6 $R6 + 1
      ${if} $R6 < 40
        Sleep 500
        Goto rename
      ${endif}
      Goto failed
    ${endif}
  unpacked:
  System::Call 'kernel32::CloseHandle(p R8)'

  launch:
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_DIR", "$EXEDIR").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_FILE", "$EXEPATH").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PORTABLE_EXECUTABLE_APP_FILENAME", "${APP_FILENAME}").r0'
  System::Call 'Kernel32::SetEnvironmentVariable(t, t)i ("PENTAMARK_READY_FILE", "$INSTDIR\.pronto").r0'
  SetOutPath $EXEDIR
  ${StdUtils.GetAllParameters} $R0 0
  ${StdUtils.ExecShellWaitEx} $R1 $R2 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "open" "$R0"
  ${if} $R1 != "ok"
    MessageBox MB_OK|MB_ICONEXCLAMATION "O Windows não permitiu iniciar o PentaMark.$\r$\nVerifique se o antivírus bloqueou este arquivo:$\r$\n$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Quit
  ${endif}

  # Keep the image on screen until the app has a window of its own.
  StrCpy $R8 $R2 "" 6 # StdUtils returns the handle as "hProc:<hex>".
  StrCpy $R6 0
  ${do}
    FindWindow $R5 "Chrome_WidgetWin_1" "Abrindo PentaMark"
    ${if} $R5 = 0
      FindWindow $R5 "Chrome_WidgetWin_1" "PentaMark"
    ${endif}
    ${if} $R5 <> 0
      System::Call 'user32::IsWindowVisible(p R5) i .R5'
    ${endif}
    ${if} $R5 <> 0
      ${break}
    ${endif}
    System::Call 'kernel32::WaitForSingleObject(p 0x$R8, i 100) i .R4'
    ${if} $R4 = 0
      ${break}
    ${endif}
    IntOp $R6 $R6 + 1
  ${loopUntil} $R6 > 1200
  BgImage::Destroy
  ${StdUtils.WaitForProcEx} $R3 $R2

  # Copies left by earlier versions. A copy in use cannot be renamed, so it stays.
  FindFirst $R4 $R5 "$R7\*"
  ${doWhile} $R5 != ""
    ${if} $R5 != "."
    ${andIf} $R5 != ".."
    ${andIf} $R5 != "${UNPACK_DIR_NAME}"
      ClearErrors
      ${if} ${FileExists} "$R7\$R5\${APP_EXECUTABLE_FILENAME}"
        Rename "$R7\$R5" "$R7\apagar"
        ${ifNot} ${Errors}
          RMDir /r "$R7\apagar"
        ${endif}
      ${endif}
    ${endif}
    FindNext $R4 $R5
  ${loop}
  FindClose $R4
  SetErrorLevel $R3
  Quit

  failed:
  BgImage::Destroy
  RMDir /r "$INSTDIR.novo"
  MessageBox MB_OK|MB_ICONEXCLAMATION "Não foi possível preparar o PentaMark.$\r$\n$\r$\nO disco pode estar cheio (são necessários cerca de 500 MB livres), o download pode ter ficado incompleto ou o antivírus pode ter bloqueado os arquivos.$\r$\n$\r$\nPasta: $R7$\r$\nSuas notas não foram alteradas."
  SetErrorLevel 2
SectionEnd
