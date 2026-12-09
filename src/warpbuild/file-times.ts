/* eslint-disable i18n-text/no-en, import/no-unresolved -- upstream conventions; no TS import resolver configured */
import * as core from '@actions/core'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as stateHelper from '../state-helper.js'
import {IGitCommandManager} from '../git-command-manager.js'
import {IGitSourceSettings} from '../git-source-settings.js'

// Kept file times. A fresh checkout gives every file a new time, so build tools that compare
// file times build all the code again, also when the build output of the last job is on the
// Warp Drive. After the checkout, a path whose content did not change since the job that saved
// the drive gets back the time it had in that job. Every other path gets a new time that is later
// than every time the drive has seen. The post step seals the list and drops each path that the
// job changed. An old time is used only from a sealed list of the job that saved the drive, with
// the same checkout salt. Best effort: no error reaches the caller.

const LIST_VERSION = 1
// A new value makes each Warp Drive keep no time for one job, so that a drive that holds a stale
// build output from a fixed bug builds it again. A new LIST_VERSION would also drop the high
// water. 2: a link that points somewhere new.
const SALT_VERSION = 2
const LIST_FOLDER = 'checkout-file-times'
// Not documented for customers: let tests run before the runner writes the state folder and the
// boot copy.
const STATE_DIR_ENV = 'WARPBUILD_CHECKOUT_STATE_DIR'
const BOOT_ID_FILE_ENV = 'WARPBUILD_CHECKOUT_BOOT_ID_FILE'
const DEFAULT_STATE_DIRS: {[platform: string]: string} = {
  linux: '/run/warpbuild-sticky-disk/.warpbuild',
  darwin: '/Volumes/warpdisk/.warpbuild'
}
// The start script writes the boot copy at each boot, on a file system that starts empty.
const DEFAULT_BOOT_ID_FILES: {[platform: string]: string} = {
  linux: '/run/warpbuild-job-id',
  darwin: '/var/run/warpbuild-job-id'
}
// A larger tree could make the pass run out of memory, and no catch stops that.
export const MAX_TREE_ENTRIES = 400_000
const MAX_ID_BYTES = 256
const MAX_LIST_BYTES = 64 * 1024 * 1024
const MAX_ATTRIBUTES_BYTES = 1024 * 1024
// Up to MAX_FUTURE_MS ahead, the pass waits for a new time. Further ahead, it skips the job and
// keeps the list's high water until the clock passes it: a lower high water after a real clock
// fault can keep a stale output for ever. Only a broken or hostile writer puts a time more than
// MAX_TRUSTED_FUTURE_MS ahead; such a list is dropped.
const MAX_FUTURE_MS = 5000
const MAX_TRUSTED_FUTURE_MS = 30 * 24 * 60 * 60 * 1000
// The longest wait: a new time 5 s ahead, plus one second on a whole-second file system.
const MAX_WAIT_MS = 6000
const NS_PER_S = 1_000_000_000n
const ROOT = '.'
const TREE = '040000'
const SYMLINK = '120000'
const GITLINK = '160000'
// What a name that is not valid UTF-8 becomes after decoding.
const REPLACEMENT_CHARACTER = String.fromCharCode(0xfffd)

// Config that changes the bytes that git writes for an object.
const SALT_CONFIG =
  '^(core\\.(autocrlf|eol|symlinks|filemode|ignorecase|precomposeunicode|attributesfile)|filter\\..*|lfs\\.fetch(include|exclude))$'

// [git mode, object id, size on disk (null for a folder), mtime in whole seconds, ctime in ns]
type Entry = [string, string, number | null, number, string]

interface FileTimesList {
  version: number
  state: 'open' | 'sealed'
  jobId: string
  salt: string
  highWater: number
  entries: {[path: string]: Entry}
}

interface TreeEntry {
  path: string
  mode: string
  oid: string
}

interface WorkTreePath extends TreeEntry {
  size: number | null
}

interface JobState {
  stateDir: string
  jobId: string
}

// The input is on by default, and most jobs have no Warp Drive. A quiet skip is a normal case
// like that, so it goes to the debug log only.
interface Skip {
  reason: string
  quiet: boolean
}

interface Limits {
  maxTreeEntries: number
  maxListBytes: number
}

// Read before prepareExistingDirectory changes the folder.
export function isReusedWorkTree(
  settings: IGitSourceSettings,
  isExisting: boolean
): boolean {
  return (
    settings.restoreFileTimes &&
    isExisting &&
    fs.existsSync(path.join(settings.repositoryPath, '.git'))
  )
}

// Runs after the work tree is final. Never throws.
export async function restore(
  settings: IGitSourceSettings,
  git: IGitCommandManager,
  reusedWorkTree: boolean,
  {
    maxTreeEntries = MAX_TREE_ENTRIES,
    maxListBytes = MAX_LIST_BYTES
  }: Partial<Limits> = {}
): Promise<void> {
  // Debug only: with the input off, the log must look as it does today.
  if (!settings.restoreFileTimes) {
    core.debug(
      "WarpBuild file times skipped: the input 'restore-file-times' is not true"
    )
    return
  }
  const progress = {touched: false, refreshed: false}
  try {
    const state = prepareJobState(reusedWorkTree)
    if ('reason' in state) {
      const message = `WarpBuild file times skipped: ${state.reason}`
      if (state.quiet) {
        core.debug(message)
      } else {
        core.info(message)
      }
      return
    }
    core.startGroup('WarpBuild: restoring file times')
    try {
      await restoreInner(
        settings,
        git,
        state,
        {maxTreeEntries, maxListBytes},
        progress
      )
    } finally {
      core.endGroup()
    }
  } catch (error) {
    core.warning(`WarpBuild file times skipped: ${error}`)
    // Without a refresh, git shows each file with a changed time as modified.
    if (progress.touched && !progress.refreshed) {
      try {
        await git.tryRefreshIndex()
      } catch {
        // Best effort.
      }
    }
  }
}

// The state folder and this job's id, or the reason to skip.
function prepareJobState(reusedWorkTree: boolean): JobState | Skip {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    return {
      reason: `the platform '${process.platform}' is not supported`,
      quiet: true
    }
  }
  if (process.env[STATE_DIR_ENV] && !process.env[BOOT_ID_FILE_ENV]) {
    return {
      reason: `${STATE_DIR_ENV} is set, but ${BOOT_ID_FILE_ENV} is not`,
      quiet: false
    }
  }
  const stateDir =
    process.env[STATE_DIR_ENV] || DEFAULT_STATE_DIRS[process.platform]
  if (!isRealFolder(stateDir) || !isWritable(stateDir)) {
    return {
      reason: `the state folder '${stateDir}' is not there or not writable (no Warp Drive)`,
      quiet: true
    }
  }

  const bootIdFile =
    process.env[BOOT_ID_FILE_ENV] || DEFAULT_BOOT_ID_FILES[process.platform]
  const jobId = readId(path.join(stateDir, 'job-id'))
  const bootId = readId(bootIdFile)
  let idProblem = ''
  let quiet = false
  if (!jobId) {
    idProblem = `'job-id' in '${stateDir}' is missing or empty`
  } else if (!bootId) {
    idProblem = `the boot copy '${bootIdFile}' is missing or empty`
    // Normal for a job container that sees the drive but not the boot copy, and for a start
    // script from before kept file times.
    quiet = true
  } else if (bootId !== jobId) {
    idProblem = `the boot copy '${bootIdFile}' does not hold the id in 'job-id'`
  }
  if (idProblem) {
    // The start script of this boot did not change the ids. This job can change the build
    // output, so no list on the drive may be used again.
    reopenAllLists(stateDir)
    return {
      reason: `${idProblem}, so this boot did not change the ids; each list on the drive is now open`,
      quiet
    }
  }

  if (reusedWorkTree) {
    return {
      reason: 'the work tree was already there, so git kept its file times',
      quiet: true
    }
  }
  return {stateDir, jobId}
}

async function restoreInner(
  settings: IGitSourceSettings,
  git: IGitCommandManager,
  {stateDir, jobId}: JobState,
  {maxTreeEntries, maxListBytes}: Limits,
  progress: {touched: boolean; refreshed: boolean}
): Promise<void> {
  const started = Date.now()
  const workTree = settings.repositoryPath
  const prevJobId = readId(path.join(stateDir, 'prev-job-id'))

  let listing: string | undefined
  let rootTree: string
  try {
    listing = await git.lsTree('HEAD', maxTreeEntries)
    rootTree = await git.revParse('HEAD^{tree}', true)
  } catch (error) {
    core.info(`WarpBuild file times skipped: git could not list HEAD: ${error}`)
    return
  }
  if (listing === undefined) {
    core.info(
      `WarpBuild file times skipped: the tree has more than ${maxTreeEntries} files, links and folders`
    )
    return
  }
  const tree = parseTree(listing, rootTree)
  const listDir = ensureListFolder(stateDir)
  const listPath = path.join(
    listDir,
    `${sha256(`${settings.repositoryOwner}/${settings.repositoryName}\n${workTree}`)}.json`
  )
  const salt = await computeSalt(settings, git, tree)
  const {paths, subSecond} = scanWorkTree(workTree, tree)

  let old = readList(listPath, maxListBytes)
  let notUsable = getListNotUsableReason(
    old,
    jobId,
    prevJobId,
    salt,
    paths.filter(p => p.mode === SYMLINK)
  )
  if (old && !hasTrustedTimes(old)) {
    // This job then works as a first job.
    old = {
      ...old,
      state: 'open',
      highWater: Math.floor(Date.now() / 1000),
      entries: {}
    }
    writeList(listPath, old, maxListBytes)
    notUsable = 'the list has a time that is not trusted'
    core.warning(
      `WarpBuild file times: the list on the Warp Drive has a time more than ${MAX_TRUSTED_FUTURE_MS / 86_400_000} days in the future, or a time that is not a whole number of seconds, so it is dropped and no time from it is kept`
    )
  } else if (notUsable) {
    core.info(`WarpBuild file times: no time is kept: ${notUsable}`)
  }
  const oldEntries = new Map(
    old && !notUsable ? Object.entries(old.entries) : []
  )

  // Later than every time of the list, also of a list that is not usable.
  const newTime = Math.max(
    Math.floor(Date.now() / 1000) + 1,
    old ? getNewestTime(old) + 1 : 0
  )
  if (newTime * 1000 - Date.now() > MAX_FUTURE_MS) {
    // Keep the list's times, so that a later new time stays later than all of them.
    reopenList(listPath, maxListBytes)
    core.warning(
      `WarpBuild file times skipped: the clock is behind the last job on this Warp Drive (the new file time ${newTime} is more than ${MAX_FUTURE_MS / 1000} s in the future). The work tree keeps the times that git gave it.`
    )
    return
  }

  // Folders last and deepest first: a change in a folder changes the folder's time.
  const depth = (p: string): number => (p === ROOT ? 0 : p.split('/').length)
  const ordered = [
    ...paths.filter(p => p.mode !== TREE),
    ...paths
      .filter(p => p.mode === TREE)
      .sort((a, b) => depth(b.path) - depth(a.path))
  ]
  const times = new Map<string, number>()
  progress.touched = true
  for (const p of ordered) {
    const entry = oldEntries.get(p.path)
    const time =
      entry && entry[0] === p.mode && entry[1] === p.oid && entry[2] === p.size
        ? entry[3]
        : newTime
    try {
      fs.lutimesSync(getAbsolutePath(workTree, p.path), newTime, time)
      times.set(p.path, time)
    } catch (error) {
      core.debug(`Could not set the time of '${p.path}': ${error}`)
    }
  }

  const entries = new Map<string, Entry>()
  const counts = {files: 0, newFiles: 0, folders: 0, newFolders: 0}
  for (const p of paths) {
    const time = times.get(p.path)
    const stats =
      time === undefined
        ? undefined
        : tryLstat(getAbsolutePath(workTree, p.path))
    if (
      time === undefined ||
      !stats ||
      !hasMode(stats, p.mode) ||
      stats.mtimeNs !== BigInt(time) * NS_PER_S
    ) {
      continue
    }
    entries.set(p.path, [p.mode, p.oid, p.size, time, `${stats.ctimeNs}`])
    if (p.mode === TREE) {
      counts.folders++
      counts.newFolders += time === newTime ? 1 : 0
    } else {
      counts.files++
      counts.newFiles += time === newTime ? 1 : 0
    }
  }

  const refreshStarted = Date.now()
  if (!(await git.tryRefreshIndex())) {
    core.warning(
      'WarpBuild file times: git update-index --refresh failed, so git can show unchanged files as modified'
    )
  }
  progress.refreshed = true
  const refreshMs = Date.now() - refreshStarted

  const gotNewTime = [...times.values()].includes(newTime)
  const newList: FileTimesList = {
    version: LIST_VERSION,
    state: 'open',
    jobId,
    salt,
    // newTime - 1 is not in the future, and still not before any time of the old list.
    highWater: gotNewTime ? newTime : newTime - 1,
    entries: Object.fromEntries(entries)
  }
  const written = writeList(listPath, newList, maxListBytes)
  if (!written) {
    // Without entries, but with a high water that keeps the next new times later than this job's.
    if (!writeList(listPath, {...newList, entries: {}}, maxListBytes)) {
      reopenList(listPath, maxListBytes)
    }
    core.info(
      `WarpBuild file times: the repository is too large for kept file times (its list would be more than ${maxListBytes} bytes), so the next job keeps no time`
    )
  }
  const passMs = Date.now() - started

  // No file may have a time in the future when the next step starts. A file system that keeps
  // whole seconds only gives a later write the same times as ours in the same second, so then
  // also let that second pass, or the post step cannot see the write.
  let waitUntil = gotNewTime ? newTime : 0
  if (!subSecond) {
    waitUntil = Math.max(waitUntil, Math.floor(Date.now() / 1000)) + 1
  }
  await sleepUntil(waitUntil * 1000)
  if (written) {
    stateHelper.setFileTimes(listPath, jobId)
  }

  const notSet = tree.length - entries.size
  const parts = [
    `files kept ${counts.files - counts.newFiles}, new ${counts.newFiles}`,
    `folders kept ${counts.folders - counts.newFolders}, new ${counts.newFolders}`,
    ...(notSet ? [`not set ${notSet}`] : []),
    `${toSeconds(passMs)} s (git index refresh ${toSeconds(refreshMs)} s), clock wait ${toSeconds(Date.now() - started - passMs)} s`
  ]
  core.info(`WarpBuild file times: ${parts.join('; ')}`)
}

// The post step: keep only the paths that the job did not change, and seal the list.
// Never throws.
export async function seal(
  workTree: string,
  listPath: string,
  jobId: string,
  jobStatus: string
): Promise<void> {
  if (!workTree || !listPath || !jobId) {
    return
  }
  try {
    const listDir = path.dirname(listPath)
    if (!isRealFolder(listDir) || !isRealFolder(path.dirname(listDir))) {
      core.info(
        `WarpBuild file times: '${listDir}' is not a real folder, so the list is not sealed`
      )
      return
    }
    const list = readList(listPath)
    if (!list || list.state !== 'open' || list.jobId !== jobId) {
      core.info(
        'WarpBuild file times: the list is not the open list of this job, so it is not sealed'
      )
      return
    }
    // A failed or cancelled job can leave a broken output, such as a make target that its recipe
    // wrote before it failed. The list stays open, so the next job gives every path a new time.
    // The high water moves to now, so that this new time is also later than such an output.
    if (jobStatus !== 'success') {
      writeList(listPath, {
        ...list,
        highWater: Math.max(Math.floor(Date.now() / 1000), list.highWater)
      })
      core.info(
        `WarpBuild file times: the job did not pass (status '${jobStatus}'), so the list is not sealed and the next job keeps no file time`
      )
      return
    }
    const kept = new Map<string, Entry>()
    let newest = list.highWater
    for (const [p, entry] of Object.entries(list.entries)) {
      const stats = tryLstat(getAbsolutePath(workTree, p))
      // ctime also shows a write that put the old mtime back, such as `cp -p` or a tar extract.
      if (
        !stats ||
        !hasMode(stats, entry[0]) ||
        (entry[2] !== null && Number(stats.size) !== entry[2]) ||
        stats.mtimeNs !== BigInt(entry[3]) * NS_PER_S ||
        `${stats.ctimeNs}` !== entry[4]
      ) {
        continue
      }
      kept.set(p, entry)
      newest = Math.max(newest, entry[3])
    }
    const sealed = writeList(listPath, {
      ...list,
      state: 'sealed',
      highWater: Math.max(Math.floor(Date.now() / 1000), newest),
      entries: Object.fromEntries(kept)
    })
    if (!sealed) {
      core.info(
        'WarpBuild file times: the repository is too large for kept file times, so the list is not sealed'
      )
      return
    }
    core.info(
      `WarpBuild file times: sealed the list, ${kept.size} of ${Object.keys(list.entries).length} paths are unchanged`
    )
  } catch (error) {
    core.warning(`WarpBuild file times: the list is not sealed: ${error}`)
  }
}

// A real folder in the state folder, so that no read or write follows a link out of it.
function ensureListFolder(stateDir: string): string {
  const listDir = path.join(stateDir, LIST_FOLDER)
  try {
    fs.mkdirSync(listDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error
    }
  }
  if (!isRealFolder(stateDir) || !isRealFolder(listDir)) {
    throw new Error(`'${listDir}' is not a real folder`)
  }
  return listDir
}

function reopenAllLists(stateDir: string): void {
  const listDir = path.join(stateDir, LIST_FOLDER)
  const stats = tryLstat(listDir)
  if (!stats) {
    return
  }
  if (!stats.isDirectory()) {
    // A good pass never reads a list from it either.
    core.warning(
      `WarpBuild file times: '${listDir}' is not a real folder, so its lists are not changed`
    )
    return
  }
  for (const name of fs.readdirSync(listDir)) {
    if (name.endsWith('.json')) {
      reopenList(path.join(listDir, name))
    }
  }
}

// An open list is never used again. Its entries and high water stay, so that a later new time
// stays later than every earlier time.
function reopenList(listPath: string, maxListBytes = MAX_LIST_BYTES): void {
  const list = readList(listPath, maxListBytes)
  if (list?.state === 'open') {
    return
  }
  if (list) {
    try {
      if (writeList(listPath, {...list, state: 'open'}, maxListBytes)) {
        return
      }
    } catch (error) {
      core.debug(`Could not open the list '${listPath}': ${error}`)
    }
  }
  try {
    fs.unlinkSync(listPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      core.warning(
        `WarpBuild file times: could not open or remove the list '${listPath}': ${error}`
      )
    }
  }
}

function getListNotUsableReason(
  list: FileTimesList | null,
  jobId: string,
  prevJobId: string,
  salt: string,
  links: TreeEntry[]
): string | null {
  if (!list) {
    return 'there is no readable list from the last job'
  }
  if (list.state !== 'sealed') {
    return 'the list is open (the last job did not seal it, or a later boot did not change the ids)'
  }
  if (!prevJobId || prevJobId === jobId || list.jobId !== prevJobId) {
    return 'the list is not from the job that saved this Warp Drive'
  }
  if (list.salt !== salt) {
    return "the checkout settings or this action's version are not the same as in the last job"
  }
  if (getNewestTime(list) * 1000 > Date.now()) {
    return 'the list has a time that is later than now'
  }
  // Build tools read the time of the file that a link points to. When only the link changed, that
  // file keeps its old time, and the tool does not see the change.
  const link = links.find(e => {
    const entry = Object.hasOwn(list.entries, e.path)
      ? list.entries[e.path]
      : undefined
    return entry?.[0] !== SYMLINK || entry[1] !== e.oid
  })
  if (link) {
    // JSON, so that a newline in the name cannot start a new line of the log.
    return `the list of the last job has no matching entry for the link ${JSON.stringify(link.path)}, and build tools read the time of the file that a link points to`
  }
  return null
}

function hasTrustedTimes(list: FileTimesList): boolean {
  const times = [list.highWater, ...Object.values(list.entries).map(e => e[3])]
  return (
    times.every(t => Number.isSafeInteger(t) && t > 0) &&
    (getNewestTime(list) + 1) * 1000 - Date.now() <= MAX_TRUSTED_FUTURE_MS
  )
}

function getNewestTime(list: FileTimesList): number {
  let newest = list.highWater
  for (const entry of Object.values(list.entries)) {
    newest = Math.max(newest, entry[3])
  }
  return newest
}

async function computeSalt(
  settings: IGitSourceSettings,
  git: IGitCommandManager,
  tree: TreeEntry[]
): Promise<string> {
  const config = sortConfigByKey(await git.getEffectiveConfig(SALT_CONFIG))
  const attributesFile = getGlobalAttributesFile(
    config,
    settings.repositoryPath
  )
  const attributes = tree
    .filter(e => path.posix.basename(e.path) === '.gitattributes')
    .map(e => `${e.mode} ${e.oid} ${e.path}`)
  return sha256(
    JSON.stringify({
      version: LIST_VERSION,
      saltVersion: SALT_VERSION,
      platform: process.platform,
      arch: process.arch,
      workTree: settings.repositoryPath,
      config,
      globalAttributes: [attributesFile, hashSaltFile(attributesFile)],
      infoAttributes: hashSaltFile(
        path.join(settings.repositoryPath, '.git', 'info', 'attributes')
      ),
      lfs: settings.lfs,
      lfsSkipSmudge: process.env['GIT_LFS_SKIP_SMUDGE'] ?? null,
      lfsConfig: tree.find(e => e.path === '.lfsconfig')?.oid ?? null,
      sparseCheckout: settings.sparseCheckout
        ? {
            patterns: settings.sparseCheckout,
            coneMode: settings.sparseCheckoutConeMode
          }
        : null,
      attributes,
      imageOS: process.env['ImageOS'] ?? null,
      imageVersion: process.env['ImageVersion'] ?? null
    })
  )
}

// `git lfs install` writes its keys in an order that changes from job to job, so the salt uses the
// lines sorted by key. The sort is stable: the values of a key that is set more than one time keep
// their order, because git uses the last one.
function sortConfigByKey(config: string): string {
  const key = (line: string): string => line.split(' ', 1)[0]
  return config
    .split('\n')
    .filter(line => line)
    .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
    .join('\n')
}

// The file in core.attributesFile, else git's default. When the action gave git a temporary HOME,
// git did not read the default file under the real HOME; hashing that file too only costs kept
// times when it changes.
function getGlobalAttributesFile(config: string, workTree: string): string {
  let value = ''
  for (const line of config.split('\n')) {
    if (line.startsWith('core.attributesfile ')) {
      value = line.slice('core.attributesfile '.length)
    }
  }
  if (value) {
    return value.startsWith('~/')
      ? path.join(os.homedir(), value.slice(2))
      : path.resolve(workTree, value)
  }
  const configHome =
    process.env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config')
  return path.join(configHome, 'git', 'attributes')
}

// A missing file counts as empty. Git follows links here, so this read does too.
function hashSaltFile(file: string): string {
  const content = readSmallFile(file, MAX_ATTRIBUTES_BYTES, true)
  if (content !== undefined) {
    return sha256(content)
  }
  if (!fs.existsSync(file)) {
    return ''
  }
  throw new Error(
    `'${file}' is not a regular file of at most ${MAX_ATTRIBUTES_BYTES} bytes`
  )
}

function parseTree(listing: string, rootTree: string): TreeEntry[] {
  const entries: TreeEntry[] = [{path: ROOT, mode: TREE, oid: rootTree}]
  for (const record of listing.split('\0')) {
    if (!record) {
      continue
    }
    const tab = record.indexOf('\t')
    const [mode, , oid] = record.slice(0, Math.max(tab, 0)).split(' ')
    if (tab < 0 || !mode || !oid) {
      throw new Error(`unexpected git ls-tree output '${record}'`)
    }
    entries.push({path: record.slice(tab + 1), mode, oid})
  }
  return entries
}

// The paths that git wrote and that the pass may change. A path is left out when it is not on
// disk with the type that git gave it, when it shares its inode with another path (a collision on
// a file system that ignores case or folds Unicode forms), or when its folder is left out (so no
// lstat or lutimes goes through a symbolic link). Submodules are left out.
function scanWorkTree(
  workTree: string,
  tree: TreeEntry[]
): {paths: WorkTreePath[]; subSecond: boolean} {
  const found: Array<WorkTreePath & {inode: string}> = []
  const folders = new Set<string>()
  const inodes = new Map<string, number>()
  let subSecond = false
  for (const entry of tree) {
    if (
      entry.mode === GITLINK ||
      entry.path.includes(REPLACEMENT_CHARACTER) ||
      (entry.path !== ROOT && !folders.has(path.posix.dirname(entry.path)))
    ) {
      continue
    }
    const stats = tryLstat(getAbsolutePath(workTree, entry.path))
    if (!stats || !hasMode(stats, entry.mode)) {
      continue
    }
    if (entry.mode === TREE) {
      folders.add(entry.path)
    }
    const inode = `${stats.dev}:${stats.ino}`
    inodes.set(inode, (inodes.get(inode) ?? 0) + 1)
    subSecond ||= stats.mtimeNs % NS_PER_S !== 0n
    found.push({
      ...entry,
      size: entry.mode === TREE ? null : Number(stats.size),
      inode
    })
  }
  if (!folders.has(ROOT)) {
    throw new Error(`the work tree '${workTree}' is not a folder`)
  }

  const eligibleFolders = new Set<string>()
  const paths: WorkTreePath[] = []
  for (const {inode, ...p} of found) {
    if (
      inodes.get(inode) !== 1 ||
      (p.path !== ROOT && !eligibleFolders.has(path.posix.dirname(p.path)))
    ) {
      continue
    }
    if (p.mode === TREE) {
      eligibleFolders.add(p.path)
    }
    paths.push(p)
  }
  return {paths, subSecond}
}

function hasMode(stats: fs.BigIntStats, mode: string): boolean {
  switch (mode) {
    case TREE:
      return stats.isDirectory()
    case SYMLINK:
      return stats.isSymbolicLink()
    case '100644':
    case '100755':
      return stats.isFile()
    default:
      return false
  }
}

function readList(
  listPath: string,
  maxListBytes = MAX_LIST_BYTES
): FileTimesList | null {
  const text = readSmallFile(listPath, maxListBytes)
  if (text === undefined) {
    return null
  }
  let list: Partial<FileTimesList> | null
  try {
    list = JSON.parse(text)
  } catch {
    return null
  }
  const valid =
    !!list &&
    list.version === LIST_VERSION &&
    (list.state === 'open' || list.state === 'sealed') &&
    typeof list.jobId === 'string' &&
    typeof list.salt === 'string' &&
    typeof list.highWater === 'number' &&
    typeof list.entries === 'object' &&
    list.entries !== null &&
    !Array.isArray(list.entries) &&
    Object.values(list.entries).every(isEntry)
  return valid ? (list as FileTimesList) : null
}

function isEntry(entry: unknown): boolean {
  return (
    Array.isArray(entry) &&
    entry.length === 5 &&
    typeof entry[0] === 'string' &&
    typeof entry[1] === 'string' &&
    (entry[2] === null || Number.isSafeInteger(entry[2])) &&
    typeof entry[3] === 'number' &&
    typeof entry[4] === 'string'
  )
}

// A random temp name, created with O_EXCL, then fsync and rename: a reader sees the old list or
// the new one, and no write follows a link that a job left in the folder. A list that the next job
// could not read back is not written.
function writeList(
  listPath: string,
  list: FileTimesList,
  maxListBytes = MAX_LIST_BYTES
): boolean {
  const text = JSON.stringify(list)
  if (Buffer.byteLength(text) > maxListBytes) {
    return false
  }
  const temp = path.join(
    path.dirname(listPath),
    `.${crypto.randomBytes(16).toString('hex')}.tmp`
  )
  try {
    const fd = fs.openSync(temp, 'wx')
    try {
      fs.writeFileSync(fd, text)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(temp, listPath)
  } finally {
    fs.rmSync(temp, {force: true})
  }
  return true
}

// Never blocks: a FIFO, a device or a file above maxBytes gives undefined, and so does a link
// unless followLinks is set.
function readSmallFile(
  file: string,
  maxBytes: number,
  followLinks = false
): string | undefined {
  let fd: number
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY |
        fs.constants.O_NONBLOCK |
        (followLinks ? 0 : fs.constants.O_NOFOLLOW)
    )
  } catch {
    return undefined
  }
  try {
    const stats = fs.fstatSync(fd)
    if (!stats.isFile() || stats.size > maxBytes) {
      return undefined
    }
    const buffer = Buffer.alloc(stats.size)
    let length = 0
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) {
        break
      }
      length += read
    }
    return buffer.toString('utf8', 0, length)
  } catch {
    return undefined
  } finally {
    try {
      fs.closeSync(fd)
    } catch {
      // Nothing to do.
    }
  }
}

function readId(file: string): string {
  return readSmallFile(file, MAX_ID_BYTES)?.trim() ?? ''
}

function isRealFolder(folder: string): boolean {
  return !!folder && !!tryLstat(folder)?.isDirectory()
}

function isWritable(folder: string): boolean {
  try {
    fs.accessSync(folder, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

function tryLstat(file: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(file, {bigint: true})
  } catch {
    return undefined
  }
}

function getAbsolutePath(workTree: string, p: string): string {
  return p === ROOT ? workTree : path.join(workTree, p)
}

async function sleepUntil(ms: number): Promise<void> {
  const delay = Math.min(ms - Date.now(), MAX_WAIT_MS)
  if (delay > 0) {
    await new Promise(resolve => setTimeout(resolve, delay))
  }
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function toSeconds(ms: number): string {
  return (ms / 1000).toFixed(2)
}
