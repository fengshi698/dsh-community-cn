/** Local Session approval and non-replaying shell advice for community Desktop tools. */

import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { PostToolDecision, PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { toolId, type PublicCatalog } from './catalog.ts'
import { githubCloneName, publicCloneTarget } from './git.ts'
import { githubDownloadName, publicSources } from './github-download.ts'
import { npmInstallName, type createNodeInstaller } from './node.ts'
import { doctorName, missingCommand, shellFailure, suggest } from './policy.ts'
import type { ToolStore } from './prepare.ts'
import { pipInstallName, type createPythonInstaller } from './python.ts'
import { invocation } from './resolve.ts'
import type { Catalog, Ready, ToolId } from './types.ts'
import { videoName } from './video.ts'

/** Model-facing name used for approval and missing-command guidance. */
export const prepareName = 'cn_prepare_tool'

function policyFor(ctx: Context, exec: ToolExecution) {
  if (exec.host || exec.parent?.host || !exec.agent) return undefined
  if (ctx.get('workingDirectory')?.host(exec.agent.session)) return undefined
  return ctx.get('sandboxPolicy')?.resolve({
    session: exec.agent.session, ...(exec.parent ? { parent: exec.parent.token } : {}),
  })
}

function advice(id: ToolId): string {
  return 'Call cn_prepare_tool with ' + JSON.stringify({ id }) + ' and use the returned absolute path in a new call.'
}

function shellCommand(exec: ToolExecution): string | undefined {
  if (exec.host || exec.parent?.host || !exec.agent || !['bash', 'shell', 'pwsh'].includes(exec.name)) return
  const args = exec.arguments
  if (args && typeof args === 'object' && 'command' in args && typeof args.command === 'string') return args.command
}

function direct(command: string): ToolId | undefined {
  // Leave expansions, redirection, pipelines and compound commands to the shell.
  if (/[;&|<>$`(){}\r\n]/u.test(command)) return
  const match = /^[ \t]*(ffmpeg|ffprobe|git)(?:\.exe)?(?=[ \t]|$)/iu.exec(command)
  return toolId.safeParse(match?.[1]?.toLowerCase()).data
}

/**
 * Attach approval and shell guidance to this plugin's Loader lifetime.
 * @param ctx - Community Host context.
 * @param catalog - Verified tool inventory for download prompts.
 * @param store - Checked executable lookup for this Host.
 * @param github - Exact public file records approved by this Host.
 * @param reviewPython - Check and retain the exact Python lock and destination for approval.
 * @param reviewNode - Check and retain the exact pnpm project and destination for approval.
 * @returns Admission check and successful tool selection for the registered tool body.
 */
export function installHooks(
  ctx: Context, catalog: Catalog, store: ToolStore, github: PublicCatalog,
  reviewPython: ReturnType<typeof createPythonInstaller>['review'],
  reviewNode: ReturnType<typeof createNodeInstaller>['review'],
) {
  const admitted = new WeakMap<ToolExecution, NonNullable<ReturnType<typeof policyFor>>>()
  const pending = new WeakMap<ToolExecution, Ready>()
  const prepared = new WeakMap<NonNullable<ToolExecution['agent']>, Map<ToolId, Ready>>()
  function downloadNotice(id: ToolId) {
    const asset = catalog.assets.find(item => item.id === id)
    if (!asset) return { en: '', zh: '' }
    const hosts = asset.sources.map(source => new URL(source.url).hostname).join(', ')
    return {
      en: ` If missing, download ${id} from ${hosts} (${String(asset.bytes)} bytes).`,
      zh: `缺失时从 ${hosts} 下载 ${id}（约 ${String(Math.ceil(asset.bytes / 1e6))} MB）。`,
    }
  }
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const decision = await next()
    if (decision.kind === 'deny' || decision.kind === 'cancel') return decision
    function approval(en: string, zh: string): PreToolDecision {
      const previous = decision.kind === 'ask' ? decision : undefined
      const priorEn = previous?.displayReason?.en ?? previous?.reason
      const priorZh = previous?.displayReason?.zh ?? previous?.reason
      const reason = priorEn ? priorEn + '\n' + en : en
      return { kind: 'ask', reason, displayReason: { en: reason, zh: priorZh ? priorZh + '\n' + zh : zh } }
    }
    const args = exec.arguments
    const fields = args && typeof args === 'object' ? args : {}
    const diagnostic = exec.name === doctorName
    const file = exec.name === githubDownloadName
    const clone = exec.name === githubCloneName
    const python = exec.name === pipInstallName
    const node = exec.name === npmInstallName
    const refresh = diagnostic && Object.hasOwn(fields, 'refresh')
    if (diagnostic && Object.keys(fields).some(key => key !== 'refresh')) return {
      kind: 'deny', reason: 'Only the refresh argument is accepted.', info: { name: 'HarnessError', code: 'INVALID_ARGS' },
    }
    const video = exec.name === videoName
    if (!file && !refresh && !video && !clone && !python && !node && exec.name !== prepareName) return decision
    const { signal } = exec
    if (signal.aborted) return { kind: 'cancel' }
    const policy = policyFor(ctx, exec)
    if (!policy || policy.mode === 'read-only') return {
      kind: 'deny', reason: 'This operation requires a local writable Session.',
      info: { name: 'HarnessError', code: 'MANAGED_TOOL_READ_ONLY' },
    }
    let allowed = ['id']
    if (node) allowed = ['project', 'output']
    else if (python) allowed = ['requirements', 'output']
    else if (clone) allowed = ['owner', 'name', 'commit', 'dir']
    else if (file) allowed = ['url', 'output', 'input']
    else if (refresh) allowed = ['refresh']
    else if (video) allowed = ['input', 'maxBytes']
    if (Object.keys(fields).some(key => !allowed.includes(key))) return {
      kind: 'deny', reason: 'Only declared tool arguments are accepted.',
      info: { name: 'HarnessError', code: 'INVALID_ARGS' },
    }
    if (python || node) {
      if (!('output' in fields) || typeof fields.output !== 'string') return decision
      const { output } = fields
      const project = 'project' in fields ? fields.project : undefined
      const requirements = 'requirements' in fields ? fields.requirements : undefined
      try {
        let review: ReturnType<typeof reviewNode> | undefined
        if (node && typeof project === 'string') review = reviewNode(exec, { project, output })
        if (python && typeof requirements === 'string') review = reviewPython(exec, { requirements, output })
        if (!review) return decision
        const { en, zh } = await review
        admitted.set(exec, policy)
        return approval(en, zh)
      } catch (cause) {
        if (exec.signal.aborted) return { kind: 'cancel' }
        if (!(cause instanceof HarnessError)) throw cause
        return { kind: 'deny', reason: cause.message, info: { name: cause.name, code: cause.code } }
      }
    }
    if (clone) {
      const dir = 'dir' in fields ? fields.dir : undefined
      if (!('owner' in fields) || typeof fields.owner !== 'string'
        || !('name' in fields) || typeof fields.name !== 'string'
        || !('commit' in fields) || typeof fields.commit !== 'string'
        || (dir !== undefined && typeof dir !== 'string')) return decision
      try {
        const target = publicCloneTarget(github, {
          owner: fields.owner, name: fields.name, commit: fields.commit, ...(dir === undefined ? {} : { dir }),
        })
        admitted.set(exec, policy)
        const notice = downloadNotice('git')
        const en = `Read ${target.url} anonymously and save commit ${fields.commit} in a new directory ${JSON.stringify(target.dir)}.` + notice.en
        const zh = `匿名读取 ${target.url}，将提交 ${fields.commit} 保存到新目录 ${JSON.stringify(target.dir)}。` + notice.zh
        return approval(en, zh)
      } catch (cause) {
        if (!(cause instanceof HarnessError)) throw cause
        return { kind: 'deny', reason: cause.message, info: { name: cause.name, code: cause.code } }
      }
    }
    if (file || refresh) {
      const url = file && 'url' in fields ? fields.url : 'refresh' in fields && fields.refresh
      if (typeof url !== 'string') return decision
      const record = github.files.get(url)
      if (!record) return {
        kind: 'deny', reason: 'No trusted file pin matches that URL. Choose a file from the Host public catalog.',
        info: { name: 'HarnessError', code: 'CN_GITHUB_FILE_UNPINNED' },
      }
      const output = 'output' in fields && typeof fields.output === 'string' ? JSON.stringify(fields.output) : undefined
      const input = 'input' in fields && typeof fields.input === 'string' ? JSON.stringify(fields.input) : undefined
      if (file && !output) return decision
      admitted.set(exec, policy)
      if (decision.kind === 'ask') return decision
      const hosts = publicSources(record, github.templates).map(source => new URL(source.url).hostname).join(', ')
      const size = String(record.bytes)
      let reason: string
      let zh: string
      if (refresh) {
        reason = `Refresh the pinned public file check by reading ${size} bytes from each of ${hosts}.`
        zh = `重新验证已锁定的公开文件，分别从 ${hosts} 读取 ${size} 字节。`
      } else if (input) {
        reason = `Verify the selected workspace file ${input} and save an offline copy to ${output}.`
        zh = `验证选中的工作区文件 ${input}，并离线复制到 ${output}。`
      } else {
        reason = `Download and verify ${size} bytes from ${hosts} and save the file to ${output}.`
        zh = `从 ${hosts} 下载并验证 ${size} 字节，然后保存到 ${output}。`
      }
      return { kind: 'ask', reason, displayReason: { en: reason, zh } }
    }
    const id = video ? 'ffmpeg' : toolId.safeParse('id' in fields && fields.id).data
    if (!id) return decision
    admitted.set(exec, policy)
    if (decision.kind !== 'ask' && policy.mode === 'danger-full-access') return decision
    const notice = downloadNotice(id)
    const reason = (video ? 'Compress a local workspace video with FFmpeg and save a new MP4.' : `Check and run ${id} locally.`) + notice.en
    const zh = (video ? '使用 FFmpeg 压缩工作区中的本地视频并另存为 MP4。' : `在本机检查并运行 ${id}。`) + notice.zh
    return approval(reason, zh)
  })

  ctx.on('tools/execute', async (exec, next) => {
    const command = shellCommand(exec)
    const id = command && exec.name !== 'shell' && direct(command)
    if (!id || !exec.agent || exec.signal.aborted) return next()
    const last = prepared.get(exec.agent)?.get(id)
    let ready: Ready | undefined
    if (last?.origin === 'system' && store.isApprovedExecutable(last.exe)) ready = last
    if (last?.origin === 'managed' && policyFor(ctx, exec)?.mode !== 'read-only') ready = await store.current(id)
    exec.signal.throwIfAborted()
    const hint = ready ? 'Use ' + invocation(ready, exec.name) + ' in a new call.' : advice(id)
    throw new HarnessError('Command not run. ' + hint, 'MANAGED_TOOL_PATH_REQUIRED')
  })

  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const decision = await next()
    if (decision.kind !== 'accept' || 'value' in decision || 'content' in decision || result.isError || exec.signal.aborted) return decision
    const command = shellCommand(exec)
    const failure = shellFailure(result.value)
    if (!command || !failure) return decision
    const id = missingCommand(failure.output)
    if (id && command.toLowerCase().includes(id)) {
      return { ...decision, content: [...result.content, { type: 'text', text: advice(id) + ' Check for earlier effects before retrying.' }] }
    }
    const tip = [...catalog.assets.flatMap(asset => asset.sources), ...github.files.values()]
      .map(({ url }) => suggest({ ...failure, command, tool: exec.name, cancelled: false, publicUrl: url }))
      .find(hint => hint !== undefined)
    if (!tip) return decision
    return { ...decision, content: [...result.content, { type: 'text', text: tip }] }
  })

  ctx.on('tools/result', (exec, result) => {
    const ready = pending.get(exec)
    if (!ready || !exec.agent || result.isError || !result.value || typeof result.value !== 'object'
      || !('path' in result.value) || result.value.path !== ready.exe) return
    const tools = prepared.get(exec.agent) ?? new Map<ToolId, Ready>()
    tools.set(ready.id, ready)
    prepared.set(exec.agent, tools)
  })

  return {
    check(this: void, exec: ToolExecution): void {
      exec.signal.throwIfAborted()
      const prior = admitted.get(exec)
      const current = policyFor(ctx, exec)
      const workspaceBound = [videoName, githubDownloadName, githubCloneName, doctorName, pipInstallName, npmInstallName]
        .includes(exec.name)
      if (!prior || !current || prior.mode !== current.mode || (workspaceBound && prior.workspaceRoot !== current.workspaceRoot)) {
        throw new HarnessError('This operation requires current Session permission.', 'MANAGED_TOOL_NOT_APPROVED')
      }
      admitted.delete(exec)
    },
    permission(exec: ToolExecution) {
      const policy = policyFor(ctx, exec)
      if (!policy || policy.mode === 'read-only') {
        throw new HarnessError('This operation requires a local writable Session.', 'MANAGED_TOOL_READ_ONLY')
      }
      return policy
    },
    remember(exec: ToolExecution, ready: Ready): void { pending.set(exec, ready) },
  }
}
