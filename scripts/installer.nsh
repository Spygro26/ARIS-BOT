!macro customInit
  ; Prefer the user's E: drive for a fresh per-user installation.
  IfFileExists "E:\" 0 +2
    StrCpy $INSTDIR "E:\Apps\ARIS"
!macroend
