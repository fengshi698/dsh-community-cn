/** Tools exposed by the community desktop mirror plugin. */

import { githubCloneName } from './git.ts'
import { githubDownloadName } from './github-download.ts'
import { prepareName } from './hooks.ts'
import { npmInstallName } from './node.ts'
import { doctorName } from './policy.ts'
import { pipInstallName } from './python.ts'
import type { Target } from './types.ts'
import { videoName } from './video.ts'

const desktopTools = [doctorName, githubCloneName, githubDownloadName, npmInstallName, pipInstallName, prepareName, videoName]
const toolsByTarget: Record<Target, readonly string[]> = { 'win32-x64': desktopTools, 'darwin-arm64': desktopTools }

/** Supported model tools on a community Desktop platform.
 * @param target Platform selected by the community Desktop launcher.
 * @returns Tool names for the target. Install tools also require workspaceRuntime.
 */
export function enabledTools(target: Target): readonly string[] {
  return toolsByTarget[target]
}
