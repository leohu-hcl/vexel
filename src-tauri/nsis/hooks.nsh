; ArtVault NSIS Installer Hooks
; If the installer was built with bundled offline PP-OCRv5 models (-IncludeOcrModels),
; copy them into the user's ArtVault config directory on install so OCR works out of the box.

!macro NSIS_HOOK_POSTINSTALL
  ${If} ${FileExists} "$INSTDIR\models\pp-ocrv5\ppocrv5_dict.txt"
    SetShellVarContext current
    CreateDirectory "$APPDATA\artvault\ArtVault\config\models\pp-ocrv5"
    CopyFiles /SILENT "$INSTDIR\models\pp-ocrv5\*.*" "$APPDATA\artvault\ArtVault\config\models\pp-ocrv5"
  ${EndIf}
!macroend
