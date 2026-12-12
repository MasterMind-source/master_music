#define AppId "MasterMusic.Desktop"
#define AppName "Master Music"
#define AppExe "master-music-desktop.exe"
#define AppUserModelId "com.squirrel.master_music.master-music-desktop"
#if AppArchitecture == "arm64"
  #define AllowedArchitecture "arm64"
#else
  #define AllowedArchitecture "x64compatible"
#endif

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher=Master Music contributors
AppPublisherURL=https://github.com/MasterMind-source/master_music
DefaultDirName={localappdata}\Programs\{#AppName}
DefaultGroupName={#AppName}
UninstallDisplayIcon={app}\{#AppExe}
PrivilegesRequired=lowest
ArchitecturesAllowed={#AllowedArchitecture}
ArchitecturesInstallIn64BitMode={#AllowedArchitecture}
MinVersion=10.0
DisableWelcomePage=no
DisableDirPage=auto
DisableProgramGroupPage=yes
DisableReadyPage=yes
UsePreviousAppDir=yes
ShowLanguageDialog=no
RestartApplications=no
SetupIconFile=master-music.ico
WizardStyle=modern light windows11 hidebevels
WizardBackColor=white
WizardImageFile=wizard-panel.png
WizardSmallImageFile=wizard-mark.png
WizardImageBackColor=$F8F4F2
WizardSmallImageBackColor=white
OutputBaseFilename=Master-Music-{#AppVersion}-win-{#AppArchitecture}-Setup
Compression=lzma2/fast
SolidCompression=yes
#ifdef SignInstaller
SignTool=MasterMusic
SignedUninstaller=yes
#endif

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "zhcn"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Messages]
en.WelcomeLabel1=Install Master Music
en.WelcomeLabel2=Arrange, preview, and export music on this computer.%n%nChoose where to install Master Music, then decide whether to add a desktop shortcut.
en.WizardSelectDir=Installation folder
en.SelectDirDesc=Choose the folder for the application and its built-in sounds.
en.SelectDirLabel3=Projects and preferences are stored separately from this folder.
en.WizardSelectTasks=Shortcuts
en.SelectTasksDesc=Choose how you want to open Master Music.
en.SelectTasksLabel2=Master Music will be available in the Start menu.
en.FinishedHeadingLabel=Master Music is ready
en.FinishedLabel=Open Master Music now or find it in the Start menu.
en.FinishedLabelNoIcons=Master Music is installed and ready to open.
zhcn.SetupWindowTitle=%1 安装向导
zhcn.WelcomeLabel1=安装 Master Music
zhcn.WelcomeLabel2=在本地完成多轨编曲、试听与导出。%n%n接下来可以选择安装位置，以及是否创建桌面快捷方式。
zhcn.WizardSelectDir=安装位置
zhcn.SelectDirDesc=选择程序和内置音源的安装位置。
zhcn.SelectDirLabel3=工程和偏好设置保存在独立位置。
zhcn.WizardSelectTasks=快捷方式
zhcn.SelectTasksDesc=选择打开 Master Music 的方式。
zhcn.SelectTasksLabel2=安装后可从开始菜单打开 Master Music。
zhcn.InstallingLabel=正在安装 Master Music 和内置音源。
zhcn.FinishedHeadingLabel=Master Music 已准备就绪
zhcn.FinishedLabel=现在打开 Master Music，或稍后从开始菜单启动。
zhcn.FinishedLabelNoIcons=Master Music 已安装，可以打开使用。

[CustomMessages]
en.DesktopShortcut=Create a desktop shortcut
en.LaunchApp=Open Master Music
en.KeepInstallDir=Master Music is installed at %1. Reinstall to the same folder, or uninstall the application before moving it. Your projects and preferences are kept.
en.LegacyWelcome=An earlier preview is also installed. You can remove it in Windows Apps & features.
en.LegacyInstallDir=Choose a folder outside the earlier preview's installation folder.
zhcn.DesktopShortcut=创建桌面快捷方式
zhcn.LaunchApp=打开 Master Music
zhcn.KeepInstallDir=Master Music 已安装在 %1。如需更换位置，请先卸载应用。工程和偏好设置会保留。
zhcn.LegacyWelcome=检测到早期预览版，可在 Windows 的「应用和功能」中将其卸载。
zhcn.LegacyInstallDir=请选择早期预览版安装目录之外的位置。

[Tasks]
Name: "desktopicon"; Description: "{cm:DesktopShortcut}"; Flags: unchecked

[Files]
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"; WorkingDir: "{app}"; AppUserModelID: "{#AppUserModelId}"
Name: "{userdesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; WorkingDir: "{app}"; AppUserModelID: "{#AppUserModelId}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchApp}"; Flags: nowait postinstall skipifsilent

[Code]
const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\';

function HasLegacyInstall(): Boolean;
begin
  Result := RegKeyExists(HKCU, UninstallKey + 'master_music');
end;

procedure InitializeWizard();
begin
  if HasLegacyInstall() then
    WizardForm.WelcomeLabel2.Caption := WizardForm.WelcomeLabel2.Caption + #13#10#13#10 +
      CustomMessage('LegacyWelcome');
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  case CurPageID of
    wpSelectTasks, wpReady: WizardForm.NextButton.Caption := SetupMessage(msgButtonInstall);
    wpFinished: WizardForm.NextButton.Caption := SetupMessage(msgButtonFinish);
  else
    WizardForm.NextButton.Caption := SetupMessage(msgButtonNext);
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  OldDir, NewDir, LegacyRoot: String;
begin
  Result := '';
  NewDir := AddBackslash(ExpandConstant('{app}'));
  if RegQueryStringValue(HKCU, UninstallKey + '{#AppId}_is1', 'InstallLocation', OldDir) then
    if CompareText(AddBackslash(OldDir), NewDir) <> 0 then
      Result := FmtMessage(CustomMessage('KeepInstallDir'), [OldDir]);
  if HasLegacyInstall() then
  begin
    LegacyRoot := AddBackslash(ExpandConstant('{localappdata}\master_music'));
    if CompareText(Copy(NewDir, 1, Length(LegacyRoot)), LegacyRoot) = 0 then
      Result := CustomMessage('LegacyInstallDir');
  end;
end;
