; Alô Printer — Inno Setup Per-User Installer (Zero Admin UAC Required)
; Build via: iscc /DAppVersion=0.1.0 packaging\windows\alo-printer.iss

#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif

[Setup]
AppId={{8F54A0F1-5C8B-4A31-93DE-6A2A77D9F201}
AppName=Alô Printer
AppVersion={#AppVersion}
AppPublisher=Alô Printer
DefaultDirName={localappdata}\AloPrinter
DefaultGroupName=Alô Printer
DisableProgramGroupPage=yes
; Non-admin install: decreases friction & follows least-privilege principle
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=..\..\release-artifacts
OutputBaseFilename=alo-printer-setup-win32-x64
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=yes

[Files]
Source: "..\..\dist-release\alo-printer-agent.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\dist-release\SumatraPDF-3.4.6-32.exe"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist

[Icons]
Name: "{autoprograms}\Alô Printer"; Filename: "{app}\alo-printer-agent.exe"

[Registry]
; Auto-start for current user only (no Admin required)
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "AloPrinter"; ValueData: """{app}\alo-printer-agent.exe"""; Flags: uninsdeletevalue

[Run]
; Supports silent auto-update via: alo-printer-setup-win32-x64.exe /VERYSILENT /NORESTART /CLOSEAPPLICATIONS
Filename: "{app}\alo-printer-agent.exe"; Description: "Iniciar Alô Printer agora"; Flags: nowait postinstall skipifsilent
