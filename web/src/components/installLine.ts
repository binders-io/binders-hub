// The line that installs the binders command for a person and signs them in through the browser: the hub's installer
// (hub/src/routes/machines.ts) with `login` after it. Run again, it updates the command.

export const personInstall = (origin: string, windows: boolean) => windows
  ? `& ([scriptblock]::Create((irm ${origin}/install.ps1))) login`
  : `curl -fsSL ${origin}/install | sh -s -- login`
