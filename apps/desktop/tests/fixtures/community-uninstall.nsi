; Run the shipped cleanup section against private data roots and a private registry subtree.
Unicode true
RequestExecutionLevel user
Name "Community uninstall fixture"
OutFile "${FIXTURE_DATA}\write-uninstaller.exe"
InstallDir "${FIXTURE_DATA}\Uninstall App"
SilentInstall silent
SilentUnInstall silent

!include "LogicLib.nsh"
LoadLanguageFile "${NSISDIR}\Contrib\Language files\English.nlf"
!include "${INSTALLER_BUILD_DIR}\strings.nsh"
!define DSH_COMMUNITY_CHANNEL "preview"
!define DSH_COMMUNITY_CACHE "dsh-community-preview-updater"
!define DSH_ROAMING_DATA_ROOT "${FIXTURE_DATA}\Roaming"
!define DSH_LOCAL_DATA_ROOT "${FIXTURE_DATA}\Local"
!define DSH_UPDATER_CACHE_NAME "dsh-community-preview-updater"
!define DSH_COMMAND_ENVIRONMENT_KEY "${FIXTURE_REGISTRY}\Environment"
!define DSH_COMMAND_OWNER_KEY "${FIXTURE_REGISTRY}\Command\preview"
!define DSH_COMMAND_MUTEX "Local\${FIXTURE_ID}"
!define DSH_PROTOCOL_KEY "${FIXTURE_REGISTRY}\Protocols\dsh-community-preview"
!define INSTALL_REGISTRY_KEY "${FIXTURE_REGISTRY}\Installation\preview"
!define UNINSTALL_REGISTRY_KEY "${FIXTURE_REGISTRY}\Uninstall\preview"
!define APP_EXECUTABLE_FILENAME "fixture.exe"
!define UNINSTALL_FILENAME "Uninstall Fixture.exe"
!define PRODUCT_FILENAME "DeepSeek Harness"
!define APP_PACKAGE_NAME "official-package"
!define isUpdated `"" == "updated"`
Var oldDesktopLink
Var oldStartMenuLink
!include "${UNINSTALL_SOURCE}"

Section
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\${UNINSTALL_FILENAME}"
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Call un.BeginCleanup
  Call un.CleanRegistration
  Call un.CleanData
  Call un.FinishCleanup
  SetErrorLevel $UnCleanupResult
SectionEnd
