; VBLIS installer additions, included via "build.nsis.include" in package.json.
;
; customInit: builds before VBLIS_DATA_DIR kept models, the search index, caches and settings inside
; the install folder (resources\api\_internal). An upgrade runs the previous version's uninstaller
; before installing, and that deletes the whole install folder, so move those items to the
; per-user data folder that new builds use (electron/dataDir.js) first.
; api/paths.py moves anything still left behind when the app starts (e.g. portable builds).
;
; customUnInstall: a real uninstall of a per-user install ("Only for me") removes the AI runtime the
; app downloaded on first start (<data folder>\runtime, about 0.2 to 3 GB). It keeps everything else
; in the data folder: the search index, models, settings and logs. An update keeps the runtime too
; (the next version's installer runs this uninstaller with --updated, and the new version reuses the
; packs). A per-machine uninstall runs elevated, so it deletes nothing in the user's folder (a link
; the user's programs swap in between the check and the delete could redirect it) and says where
; the runtime is instead.
;
; The two messages are in Simplified Chinese when Setup runs in Chinese ($LANGUAGE 2052 or 1028),
; else in English. Not LangStrings: electron-builder compiles some 26 languages with warnings as
; errors, so each would need the string. This file is UTF-8 (electron-builder passes
; -INPUTCHARSET UTF8 to makensis).

; This file is included before electron-builder's templates load LogicLib, and the uninstaller
; function below is defined at include time
!include LogicLib.nsh

!define VBLIS_STAGING ".vblis-migrating"
; File attribute bits: FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT (a junction, a
; symbolic link and the like), and both together
!define VBLIS_ATTR_DIRECTORY 16
!define VBLIS_ATTR_REPARSE_POINT 1024
!define VBLIS_ATTR_DIRECTORY_OR_LINK 1040

; Put the data folder the installed app uses into OUT: %LOCALAPPDATA%\VBLIS, or
; %LOCALAPPDATA%\VBLIS-data when that folder is the install folder or lies inside it
; (electron/dataDir.js; a VBLIS_DATA_DIR set by the user is not looked at). Per-user even for
; per-machine installs, like the app (process.env.LOCALAPPDATA). $INSTDIR must be the install
; folder. Changes $R8 and $R9.
!macro vblisDataDir OUT
  SetShellVarContext current
  StrCpy ${OUT} "$LOCALAPPDATA\VBLIS"
  ${If} $installMode == "all"
    SetShellVarContext all
  ${EndIf}
  StrLen $R8 "$INSTDIR\"
  StrCpy $R9 "${OUT}\" $R8
  ${If} $R9 == "$INSTDIR\"
    StrCpy ${OUT} "${OUT}-data"
  ${EndIf}
!macroend

; Move one item (file or folder) from SRC to DST unless DST already has it. Aborts the installer
; if the move fails, so the uninstaller never runs while the data is still in the install folder.
!macro vblisMoveLegacyItem SRC DST NAME
  ; An empty folder at the destination counts as absent (RMDir without /r only removes empty ones)
  RMDir "${DST}\${NAME}"
  ${If} ${FileExists} "${SRC}\${NAME}"
  ${AndIfNot} ${FileExists} "${DST}\${NAME}"
    ClearErrors
    Rename "${SRC}\${NAME}" "${DST}\${NAME}"
    ${If} ${Errors}
      ; Different drive: copy into a staging folder first, then rename into place
      !insertmacro vblisRemoveFolder "${DST}\${VBLIS_STAGING}" ""
      CreateDirectory "${DST}\${VBLIS_STAGING}"
      ClearErrors
      CopyFiles /SILENT "${SRC}\${NAME}" "${DST}\${VBLIS_STAGING}"
      ${IfNot} ${Errors}
        Rename "${DST}\${VBLIS_STAGING}\${NAME}" "${DST}\${NAME}"
      ${EndIf}
      ${If} ${Errors}
        !insertmacro vblisRemoveFolder "${DST}\${VBLIS_STAGING}" ""
        ${If} $LANGUAGE == 2052
        ${OrIf} $LANGUAGE == 1028
          MessageBox MB_OK|MB_ICONSTOP "安装程序无法将 VBLIS 数据（“${NAME}”）从$\r$\n${SRC}$\r$\n移动到$\r$\n${DST}。$\r$\n$\r$\n请关闭 VBLIS，手动将其复制过去，然后重新运行安装程序。" /SD IDOK
        ${Else}
          MessageBox MB_OK|MB_ICONSTOP "Setup could not move your VBLIS data ($\"${NAME}$\") from$\r$\n${SRC}$\r$\nto$\r$\n${DST}.$\r$\n$\r$\nClose VBLIS, copy it there yourself, then run Setup again." /SD IDOK
        ${EndIf}
        Abort
      ${EndIf}
      !insertmacro vblisRemoveFolder "${DST}\${VBLIS_STAGING}" ""
      Delete "${SRC}\${NAME}"
      RMDir /r "${SRC}\${NAME}"
    ${EndIf}
  ${EndIf}
!macroend

!macro customInit
  ; $INSTDIR is the previous install location here (initMultiUser reads it from the registry)
  Push $R0
  Push $R1
  Push $R8
  Push $R9
  StrCpy $R0 "$INSTDIR\resources\api\_internal"
  ${If} ${FileExists} "$R0\*.*"
    !insertmacro vblisDataDir $R1
    CreateDirectory "$R1"
    !insertmacro vblisMoveLegacyItem "$R0" "$R1" "models"
    !insertmacro vblisMoveLegacyItem "$R0" "$R1" "chroma_data"
    !insertmacro vblisMoveLegacyItem "$R0" "$R1" "cache"
    !insertmacro vblisMoveLegacyItem "$R0" "$R1" "data"
    !insertmacro vblisMoveLegacyItem "$R0" "$R1" ".env"
  ${EndIf}
  Pop $R9
  Pop $R8
  Pop $R1
  Pop $R0
!macroend

; Defines the function <PREFIX>vblisRemoveTree, which deletes the folder whose path is on the stack
; and everything in it without ever following a junction or a symbolic link: a reparse point is
; deleted as a link (RMDir or Delete on the link itself) and never entered. NSIS's own RMDir /r does
; follow junctions (checked with the NSIS 3.0.4.1 that electron-builder uses: it emptied the folder
; a junction pointed to), which an uninstaller that may run elevated must not do inside a folder the
; user can change. Errors are ignored: a file that is in use stays. PREFIX is "un." in the
; uninstaller (a test script uses "").
!macro vblisRemoveTreeFunction PREFIX
  Function ${PREFIX}vblisRemoveTree
    Exch $R0  ; the folder
    Push $R1  ; the FindFirst handle
    Push $R2  ; an entry's name
    Push $R3  ; its attributes
    Push $R4  ; its path
    Push $R5
    ClearErrors
    FindFirst $R1 $R2 "$R0\*.*"
    ${DoUntil} ${Errors}
      ; Skip ".", ".." and every name that ends with a dot or a space: Windows drops those characters
      ; from the last part of a path, so the attribute check would see another entry (a junction
      ; named "..." looks like this folder, one named "x " like a folder "x"). Packs never hold such
      ; names (runtime_extract.py refuses them).
      StrCpy $R5 $R2 1 -1
      ${If} $R5 != "."
      ${AndIf} $R5 != " "
        StrCpy $R4 "$R0\$R2"
        System::Call "kernel32::GetFileAttributesW(w R4) i .R3"
        ${If} $R3 <> -1  ; INVALID_FILE_ATTRIBUTES: gone meanwhile
          IntOp $R5 $R3 & ${VBLIS_ATTR_REPARSE_POINT}
          ${If} $R5 <> 0
            ; A junction or link: remove the link only
            IntOp $R5 $R3 & ${VBLIS_ATTR_DIRECTORY}
            ${If} $R5 <> 0
              RMDir "$R4"
            ${Else}
              Delete "$R4"
            ${EndIf}
          ${Else}
            IntOp $R5 $R3 & ${VBLIS_ATTR_DIRECTORY}
            ${If} $R5 <> 0
              Push "$R4"
              Call ${PREFIX}vblisRemoveTree
            ${Else}
              Delete "$R4"
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      ClearErrors
      FindNext $R1 $R2
    ${Loop}
    FindClose $R1
    RMDir "$R0"
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  FunctionEnd
!macroend

; Deletes the folder PATH with <PREFIX>vblisRemoveTree; when PATH itself is a junction or a link,
; deletes only the link. Changes no register.
!macro vblisRemoveFolder PATH PREFIX
  Push $R7
  StrCpy $R7 "${PATH}"
  System::Call "kernel32::GetFileAttributesW(w R7) i .R7"
  ${If} $R7 <> -1
    IntOp $R7 $R7 & ${VBLIS_ATTR_REPARSE_POINT}
    ${If} $R7 <> 0
      RMDir "${PATH}"
    ${Else}
      Push "${PATH}"
      Call ${PREFIX}vblisRemoveTree
    ${EndIf}
  ${EndIf}
  Pop $R7
!macroend

; Removes DATA\runtime with <PREFIX>vblisRemoveTree, but only when DATA and DATA\runtime are both
; plain folders: when either is a junction or a link (or missing), nothing is deleted. Changes $R1,
; $R2 and $R3.
!macro vblisRemoveRuntime DATA PREFIX
  StrCpy $R1 "${DATA}\runtime"
  StrCpy $R2 "${DATA}"
  System::Call "kernel32::GetFileAttributesW(w R2) i .R2"
  System::Call "kernel32::GetFileAttributesW(w R1) i .R3"
  ${If} $R2 <> -1
  ${AndIf} $R3 <> -1
    IntOp $R2 $R2 & ${VBLIS_ATTR_DIRECTORY_OR_LINK}
    IntOp $R3 $R3 & ${VBLIS_ATTR_DIRECTORY_OR_LINK}
    ${If} $R2 = ${VBLIS_ATTR_DIRECTORY}
    ${AndIf} $R3 = ${VBLIS_ATTR_DIRECTORY}
      DetailPrint "Removing the AI runtime: $R1"
      Push "$R1"
      Call ${PREFIX}vblisRemoveTree
    ${Else}
      DetailPrint "Not removing $R1: it or its data folder is a link"
    ${EndIf}
  ${EndIf}
!macroend

; The uninstaller needs it for customUnInstall, the installer for customInit's legacy move
!ifdef BUILD_UNINSTALLER
  !insertmacro vblisRemoveTreeFunction "un."
!else
  !insertmacro vblisRemoveTreeFunction ""
!endif

!macro customUnInstall
  ${ifNot} ${isUpdated}
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R8
    Push $R9
    !insertmacro vblisDataDir $R0
    ${If} $installMode == "all"
      ${If} ${FileExists} "$R0\runtime\*.*"
        ${If} $LANGUAGE == 2052
        ${OrIf} $LANGUAGE == 1028
          MessageBox MB_OK|MB_ICONINFORMATION "VBLIS 下载的 AI 引擎仍保留在$\r$\n$R0\runtime$\r$\n$\r$\n删除该文件夹即可释放磁盘空间。以下文件夹中的搜索索引、模型和设置不受影响：$\r$\n$R0" /SD IDOK
        ${Else}
          MessageBox MB_OK|MB_ICONINFORMATION "VBLIS left the AI runtime it downloaded in$\r$\n$R0\runtime$\r$\n$\r$\nDelete that folder to free its disk space. Your search index, models and settings in$\r$\n$R0$\r$\nare not affected." /SD IDOK
        ${EndIf}
      ${EndIf}
    ${Else}
      !insertmacro vblisRemoveRuntime $R0 "un."
    ${EndIf}
    Pop $R9
    Pop $R8
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  ${endIf}
!macroend
