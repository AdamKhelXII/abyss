Option Explicit
Dim sh, fso, root, ps1, cmd
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
ps1 = root & "\tools\abyss-launch.ps1"
If Not fso.FolderExists(root) Then
  MsgBox "Abyss folder was not found:" & vbCrLf & root, vbCritical, "Abyss"
  WScript.Quit 1
End If
If Not fso.FileExists(ps1) Then
  MsgBox "Abyss launcher is missing:" & vbCrLf & ps1, vbCritical, "Abyss"
  WScript.Quit 1
End If
If Not fso.FileExists(root & "\server.mjs") Then
  MsgBox "Abyss server file is missing:" & vbCrLf & root & "\server.mjs", vbCritical, "Abyss"
  WScript.Quit 1
End If
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & ps1 & """"
sh.Run cmd, 0, False
