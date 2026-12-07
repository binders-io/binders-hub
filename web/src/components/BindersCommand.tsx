import { useState } from 'react'
import { CopyButton } from '../screens/settings/shared'
import { personInstall } from './installLine'

/**
 * Your binders in a terminal: the line that installs the `binders` command and signs you in, for the computer you're
 * on, and what to type after. Before, it came only with an agent, from the Agents page's install line.
 */
export function BindersCommand() {
  const [windows, setWindows] = useState(() => /Windows/.test(navigator.userAgent))
  const line = personInstall(window.location.origin, windows)
  return (
    <div className="binders-command">
      <div className="segmented" role="radiogroup" aria-label="Your computer">
        <button type="button" role="radio" aria-checked={!windows} className={!windows ? 'on' : ''} onClick={() => setWindows(false)}>macOS or Linux</button>
        <button type="button" role="radio" aria-checked={windows} className={windows ? 'on' : ''} onClick={() => setWindows(true)}>Windows</button>
      </div>
      <p>Paste this in {windows ? 'PowerShell' : 'a terminal'}. It installs <code>binders</code>, then opens this hub in your browser to sign you in.</p>
      <div className="value-box"><span className="mono">{line}</span><CopyButton value={line} label="the command" /></div>
      <p className="faint">Then <code>binders ask "where is the deploy runbook?"</code>, <code>binders cards</code>, <code>binders notes</code>, and <code>binders help</code> for the rest. It needs Node 22 or newer. Run the line again to update it.</p>
    </div>
  )
}
